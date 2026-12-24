// Member workload board: aggregate the existing team-task / story / bug /
// iteration snapshots into one tab per member. Kept pure so the host route
// and unit probes use exactly the same ownership rules.

const clean = (value) => String(value === undefined || value === null ? '' : value).trim();
const lower = (value) => clean(value).toLowerCase();
const PSEUDO = new Set(['closed', '未指派', '未记录', '已关闭', '系统', 'system']);
export const ROLE_LABELS = {
  dev: '研发',
  qa: '测试',
  pm: '项目经理',
  po: '产品经理',
  td: '研发主管',
  pd: '产品主管',
  qd: '测试主管',
  top: '高层管理',
  others: '其他',
};
export const DEFAULT_CERTIFICATIONS = ['项目管理', '技术通识', '产品设计'];
// 暂无培训/考试数据源，先提供模拟的已通过记录（包含日期和名称）。
export const MOCK_TRAININGS = [
  { date: '2026-03-18', name: '禅道项目管理流程培训' },
  { date: '2026-05-22', name: '研发安全与代码规范培训' },
  { date: '2026-07-09', name: '需求分析与产品设计培训' },
  { date: '2026-09-16', name: '高效沟通与协作培训' },
];

// 评级暂无禅道数据源，以下为演示数据；可在本地 member-certifications.json 的 ratings 中覆盖。
export const DEFAULT_MEMBER_RATINGS = {
  zml: 5,
  lxy: 4,
  luwei: 4,
  yangwei: 3,
  yjk: 4,
  zdl: 5,
  zls: 3,
  nxy: 3,
};
export const MOCK_EXAMS = [
  { date: '2026-04-02', name: '项目管理基础认证考试' },
  { date: '2026-06-11', name: '研发规范考试' },
  { date: '2026-08-27', name: '产品质量意识考试' },
];

// 能力评估暂无禅道数据源，先基于成员评级生成稳定的模拟六维评分。
export const MOCK_EVALUATION_DIMENSIONS = [
  '技术能力',
  '需求质量',
  '交付效率',
  '质量意识',
  '项目推进',
  '协作沟通',
  '学习成长',
  '创新能力',
];

function mockEvaluation(seed, rating) {
  const base = 62 + rating * 6;
  const dimensions = MOCK_EVALUATION_DIMENSIONS.map((label, index) => {
    const wave = ((seed >>> (index * 3)) & 15) - 7;
    const score = Math.max(55, Math.min(99, Math.round(base + wave)));
    return { key: 'dim' + (index + 1), label, score };
  });
  const total = Math.round(dimensions.reduce((sum, item) => sum + item.score, 0) / dimensions.length);
  const sorted = dimensions.slice().sort((a, b) => b.score - a.score);
  const top = sorted[0];
  const low = sorted[sorted.length - 1];
  return {
    total,
    dimensions,
    encouragement: '「' + top.label + '」表现突出，整体节奏稳定，继续保持这份投入。',
    advice: '建议在「' + low.label + '」上多做积累和复盘，持续打磨会更稳。',
  };
}

function mockRecords(list, seed, count) {
  const picked = [];
  const total = list.length;
  for (let i = 0; i < total && picked.length < count; i += 1) {
    picked.push(list[(seed + i) % total]);
  }
  return picked
    .map((item) => ({ date: item.date, name: item.name }))
    .sort((a, b) => b.date.localeCompare(a.date));
}

function isPseudo(account, name) {
  const a = lower(account);
  const n = lower(name);
  if (!a && !n) return true;
  return PSEUDO.has(a) || PSEUDO.has(n);
}

function amount(value) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

export function buildMemberBoard(input = {}) {
  const projects = Array.isArray(input.projects) ? input.projects : [];
  const tasks = Array.isArray(input.tasks) ? input.tasks : [];
  const stories = Array.isArray(input.stories) ? input.stories : [];
  const bugs = Array.isArray(input.bugs) ? input.bugs : [];
  const iterations = Array.isArray(input.iterations) ? input.iterations : [];
  const roster = Array.isArray(input.members) ? input.members : [];
  const roles = input.roles instanceof Map
    ? input.roles
    : new Map(Object.entries(input.roles && typeof input.roles === 'object' ? input.roles : {}));
  const departments = input.departments instanceof Map
    ? input.departments
    : new Map(Object.entries(input.departments && typeof input.departments === 'object' ? input.departments : {}));
  const certificationNames = Array.isArray(input.certifications)
    ? input.certifications.map(clean).filter(Boolean)
    : DEFAULT_CERTIFICATIONS.slice();
  const heldCerts = input.memberCertifications && typeof input.memberCertifications === 'object'
    ? input.memberCertifications
    : {};
  const ratingOverrides = input.ratings && typeof input.ratings === 'object' ? input.ratings : {};
  const excluded = new Set(
    (Array.isArray(input.excluded) ? input.excluded : [])
      .map(lower)
      .filter(Boolean),
  );
  const zentaoBaseUrl = String(input.zentaoBaseUrl || '').replace(/\/+$/, '');
  const roleCodeOf = (account, name) => {
    for (const key of [lower(account), lower(name)]) {
      if (!key || !roles.has(key)) continue;
      const raw = roles.get(key);
      const code = typeof raw === 'string' ? raw : String((raw && (raw.role || raw.code)) || '');
      if (code) return code;
    }
    return '';
  };
  const deptIdOf = (account, name) => {
    for (const key of [lower(account), lower(name)]) {
      if (!key || !roles.has(key)) continue;
      const raw = roles.get(key);
      if (raw && typeof raw === 'object') {
        const id = Number(raw.deptId !== undefined ? raw.deptId : raw.dept) || 0;
        if (id) return id;
      }
    }
    return 0;
  };
  const avatarOf = (account, name) => {
    for (const key of [lower(account), lower(name)]) {
      if (!key || !roles.has(key)) continue;
      const raw = roles.get(key);
      const avatar = String((raw && typeof raw === 'object' && raw.avatar) || '').trim();
      if (!avatar) continue;
      if (/^https?:\/\//i.test(avatar)) return avatar;
      if (zentaoBaseUrl) return zentaoBaseUrl + (avatar.startsWith('/') ? '' : '/') + avatar;
      return avatar;
    }
    return '';
  };
  const heldCertOf = (account, name) => {
    for (const key of [lower(account), lower(name)]) {
      if (!key) continue;
      const value = heldCerts[key];
      if (Array.isArray(value)) return value.map(clean).filter(Boolean);
    }
    return [];
  };
  const ratingOf = (account, name) => {
    for (const key of [lower(account), lower(name)]) {
      if (!key) continue;
      const value = Number(ratingOverrides[key]);
      if (Number.isFinite(value) && value >= 1 && value <= 5) return Math.round(value);
    }
    const fallback = Number(DEFAULT_MEMBER_RATINGS[lower(account)]);
    return Number.isFinite(fallback) && fallback >= 1 && fallback <= 5 ? Math.round(fallback) : 3;
  };

  const byKey = new Map();
  const byAccount = new Map();
  const byName = new Map();
  const blank = (account, name, key) => ({
    key,
    account,
    name,
    projectIds: new Set(),
    managedIds: new Set(),
    iterationIds: new Set(),
    tasks: { total: 0, closed: 0 },
    stories: { total: 0, closed: 0 },
    bugs: { total: 0, closed: 0 },
    taskList: [],
    storyList: [],
    bugList: [],
  });

  const ensureMember = (account, name) => {
    const a = clean(account);
    const n = clean(name);
    if (!a && !n) return null;
    if (isPseudo(a, n)) return null;
    if (excluded.has(lower(a)) || excluded.has(lower(n))) return null;
    const al = lower(a);
    const nl = lower(n);
    let member =
      (al && (byAccount.get(al) || byName.get(al))) ||
      (nl && (byName.get(nl) || byAccount.get(nl))) ||
      null;
    if (!member) {
      const key = al ? 'account:' + al : 'name:' + nl;
      if (byKey.has(key)) return byKey.get(key);
      member = blank(a, n || a, key);
      byKey.set(key, member);
    }
    if (!member.account && a) {
      member.account = a;
      byAccount.set(al, member);
    }
    if (a && !byAccount.has(al)) byAccount.set(al, member);
    if (n && (!member.name || member.name === member.account)) {
      member.name = n;
    }
    if (n && !byName.has(nl)) byName.set(nl, member);
    if (a && !byName.has(al)) byName.set(al, member);
    if (n && !byAccount.has(nl)) byAccount.set(nl, member);
    return member;
  };

  // Seed canonical accounts first so Chinese names coming from stories / bugs
  // resolve to the same person as the task roster.
  roster.forEach((person) => {
    if (person) ensureMember(person.account || person.value, person.label || person.realname || person.name);
  });
  projects.forEach((project) => {
    if (project && project.pmAccount) ensureMember(project.pmAccount, project.pm);
    else if (project && project.pm) ensureMember('', project.pm);
  });

  const projectMap = new Map();
  projects.forEach((project) => {
    if (!project) return;
    const id = amount(project.id);
    if (id) projectMap.set(id, project);
    const team = Array.isArray(project.teamMembers) ? project.teamMembers : [];
    team.forEach((item) => {
      const account = typeof item === 'string' ? item : item && (item.account || item.value);
      const member = ensureMember(account, '');
      if (member && id) member.projectIds.add(id);
    });
    const pm = ensureMember(project.pmAccount, project.pm);
    if (pm && id) {
      pm.projectIds.add(id);
      pm.managedIds.add(id);
    }
  });

  const detailItem = (item, kind) => ({
    id: Number(item.id) || 0,
    kind,
    title: item.title || item.name || '',
    status: item.status || '',
    statusText: item.statusText || item.status || '',
    projectId: amount(item.projectId),
    projectName: item.projectName || '',
    executionId: amount(item.executionId),
    executionLabel: item.executionLabel || item.executionName || '',
    assignedTo: item.assignedTo || '',
    resolver: item.resolver || item.resolvedBy || '',
    deadline: item.deadline || '',
    resolvedDate: item.resolvedDate || '',
    closedDate: item.closedDate || '',
    openedDate: item.openedDate || '',
    stageText: item.stageText || '',
    resolution: item.resolution || '',
    priority: item.priority || '',
    url: item.url || '',
  });

  const addItem = (member, item, kind) => {
    if (!member || !item) return;
    member[kind].total += 1;
    if (item.status === 'closed') member[kind].closed += 1;
    const detailKind = kind === 'tasks' ? 'taskList' : kind === 'stories' ? 'storyList' : 'bugList';
    member[detailKind].push(detailItem(item, kind === 'tasks' ? 'task' : kind === 'stories' ? 'story' : 'bug'));
    const projectId = amount(item.projectId);
    if (projectId) member.projectIds.add(projectId);
    if (kind === 'stories' && Array.isArray(item.iterations)) {
      item.iterations.forEach((iteration) => {
        const id = amount(iteration && iteration.id);
        if (id) member.iterationIds.add(id);
      });
    }
    const executionId = amount(item.executionId);
    if (executionId) member.iterationIds.add(executionId);
  };

  tasks.forEach((task) => {
    if (!task) return;
    const closed = task.status === 'closed';
    const owner = closed
      ? ensureMember(task.resolverAccount, task.resolver) || ensureMember(task.assignedToAccount, task.assignedTo)
      : ensureMember(task.assignedToAccount, task.assignedTo) || ensureMember(task.resolverAccount, task.resolver);
    addItem(owner, task, 'tasks');
  });
  stories.forEach((story) => {
    if (!story) return;
    const closed = story.status === 'closed';
    const owner = closed
      ? ensureMember(story.assignedToAccount, story.assignedTo)
      : ensureMember(story.assigneeAccount, story.assigneeName) || ensureMember(story.assignedToAccount, story.assignedTo);
    addItem(owner, story, 'stories');
  });
  bugs.forEach((bug) => {
    if (!bug) return;
    const closed = bug.status === 'closed';
    const owner = closed
      ? ensureMember(bug.resolvedByAccount, bug.resolvedBy) || ensureMember(bug.assignedToAccount, bug.assignedTo)
      : ensureMember(bug.assignedToAccount, bug.assignedTo) || ensureMember(bug.resolvedByAccount, bug.resolvedBy);
    addItem(owner, bug, 'bugs');
  });

  const iterationMap = new Map();
  iterations.forEach((iteration) => {
    if (!iteration) return;
    const id = amount(iteration.id);
    if (id) iterationMap.set(id, iteration);
  });

  const projectSummary = (project) => ({
    id: Number(project.id) || 0,
    name: project.name || '未命名项目',
    status: project.status || '',
    statusText: project.statusText || project.status || '',
    pm: project.pm || '',
    hasProduct: Number(project.hasProduct) === 0 ? 0 : 1,
  });
  const iterationSummary = (iteration) => ({
    id: Number(iteration.id) || 0,
    name: iteration.name || '未命名迭代',
    status: iteration.status || '',
    statusText: iteration.statusText || iteration.status || '',
    projectId: Number(iteration.projectId) || 0,
    projectName: iteration.projectName || '',
    begin: iteration.begin || '',
    end: iteration.end || '',
    delayed: !!iteration.delayed,
  });

  const uniqueRows = (rows) => {
    const seen = new Map();
    rows.forEach((row, index) => {
      if (!row) return;
      const key = row.id === undefined || row.id === null ? 'index:' + index : 'id:' + row.id;
      if (!seen.has(key)) seen.set(key, row);
    });
    return [...seen.values()];
  };
  const projectByName = new Map();
  projects.forEach((project) => {
    if (!project) return;
    const name = clean(project.name);
    if (name && !projectByName.has(name)) projectByName.set(name, project);
  });
  const projectOf = (row) => {
    if (!row) return null;
    const id = amount(row.projectId);
    if (id && projectMap.has(id)) return projectMap.get(id);
    const name = clean(row.projectName);
    return (name && projectByName.get(name)) || null;
  };
  const managedStats = new Map();
  projects.forEach((project) => {
    const id = amount(project && project.id);
    if (!id) return;
    managedStats.set(id, {
      iterationsCount: 0,
      currentIterations: [],
      storyTotal: 0,
      storyClosed: 0,
      bugTotal: 0,
      bugClosed: 0,
    });
  });
  iterations.forEach((iteration) => {
    const project = projectOf(iteration);
    const id = project && amount(project.id);
    const stats = id && managedStats.get(id);
    if (!stats) return;
    stats.iterationsCount += 1;
    if (iteration.status === 'doing') stats.currentIterations.push(iteration.name || '未命名迭代');
  });
  uniqueRows(stories).forEach((story) => {
    const project = projectOf(story);
    const id = project && amount(project.id);
    const stats = id && managedStats.get(id);
    if (!stats) return;
    stats.storyTotal += 1;
    if (story.status === 'closed') stats.storyClosed += 1;
  });
  uniqueRows(bugs).forEach((bug) => {
    const project = projectOf(bug);
    const id = project && amount(project.id);
    const stats = id && managedStats.get(id);
    if (!stats) return;
    stats.bugTotal += 1;
    if (bug.status === 'closed') stats.bugClosed += 1;
  });
  const managedSummary = (project) => {
    const id = amount(project.id);
    const stats = managedStats.get(id) || {
      iterationsCount: 0,
      currentIterations: [],
      storyTotal: 0,
      storyClosed: 0,
      bugTotal: 0,
      bugClosed: 0,
    };
    return Object.assign(projectSummary(project), {
      iterationsCount: stats.iterationsCount,
      currentIteration: stats.currentIterations[0] || '',
      currentIterationCount: stats.currentIterations.length,
      storyTotal: stats.storyTotal,
      storyClosed: stats.storyClosed,
      bugTotal: stats.bugTotal,
      bugClosed: stats.bugClosed,
    });
  };

  const members = [...byKey.values()]
    .map((member) => {
      const projectList = [...member.projectIds]
        .map((id) => projectMap.get(id))
        .filter(Boolean)
        .map(projectSummary)
        .sort((a, b) => a.name.localeCompare(b.name, 'zh-Hans-CN'));
      const iterationList = [...member.iterationIds]
        .map((id) => iterationMap.get(id))
        .filter(Boolean)
        .map(iterationSummary)
        .sort((a, b) => String(a.projectName || '').localeCompare(String(b.projectName || ''), 'zh-Hans-CN') || String(a.name || '').localeCompare(String(b.name || ''), 'zh-Hans-CN'));
      const managedList = [...member.managedIds]
        .map((id) => projectMap.get(id))
        .filter(Boolean)
        .map(managedSummary)
        .sort((a, b) => String(a.status || '').localeCompare(String(b.status || '')) || a.name.localeCompare(b.name, 'zh-Hans-CN'));
      const roleCode = roleCodeOf(member.account, member.name);
      const deptId = deptIdOf(member.account, member.name);
      const dept = (deptId && departments.get(deptId)) || '未分配部门';
      const avatarUrl = avatarOf(member.account, member.name);
      const held = heldCertOf(member.account, member.name);
      let seed = 0;
      for (const char of String(member.account || member.name || '')) seed = (seed * 31 + char.codePointAt(0)) >>> 0;
      const rating = ratingOf(member.account, member.name);
      return {
        key: member.key,
        account: member.account,
        name: member.name || member.account || '未命名成员',
        roleCode,
        role: ROLE_LABELS[roleCode] || roleCode || '',
        deptId,
        dept,
        avatarUrl,
        rating,
        evaluation: mockEvaluation(seed + 17, rating),
        certifications: certificationNames.map((certName) => ({ name: certName, granted: held.includes(certName) })),
        trainings: mockRecords(MOCK_TRAININGS, seed, 2),
        exams: mockRecords(MOCK_EXAMS, seed + 1, 2),
        projectsCount: projectList.length,
        managedProjectsCount: managedList.length,
        iterationsCount: iterationList.length,
        projectList,
        managedProjects: managedList,
        iterationList,
        tasks: member.tasks,
        stories: member.stories,
        bugs: member.bugs,
        taskList: member.taskList,
        storyList: member.storyList,
        bugList: member.bugList,
      };
    })
    .filter((member) => !isPseudo(member.account, member.name))
    .sort((a, b) => a.name.localeCompare(b.name, 'zh-Hans-CN'));

  return {
    members,
    totals: {
      members: members.length,
      projects: projectMap.size,
      iterations: iterationMap.size,
    },
    updatedAt: Date.now(),
  };
}
