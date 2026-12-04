# 禅道接口清单（插件使用的全部接口）

> 适用版本：插件 0.2.28，禅道开源版 **22.7**（同时兼容 16.x 及更早版本）。
> 生成方式：扫描 `lib/zentao.js` 的实际调用点 + `index.js` 的路由表，并经真实库增删改查审计（见文末「如何复核」）。

## 0. 调用层次总览

插件对禅道的访问分三层，按顺序尝试，前一层不支持才回退：

| 层 | 形态 | 说明 |
| --- | --- | --- |
| ① REST API v1 | `/api.php/v1/...` + `Token` 头 | 首选。token 由 `POST /api.php/v1/tokens` 换取，有效期 20 分钟，过期自动重取并重试一次 |
| ② 22.x 页面表单 | `/index.php?m=<模块>&f=<动作>` | REST 覆盖不到的操作（BUG 激活/关闭、需求关闭/激活、项目与迭代状态、新建迭代）走新版页面，先取页面里的 `uid` 再提交 |
| ③ 旧版页面 | `/<module>-<action>-<id>.html` | 仅在 ①② 都报 404/405 时兜底（16.x 及更早版本实际就走这一层） |

**两套凭据**：网页会话（`/index.php?m=user&f=login` 登录，cookie 30 分钟）+ REST token（`/api.php/v1/tokens`，20 分钟）。
⚠️ 调用 REST 会让网页会话失效，因此任何「取页面 uid → 提交表单」的流程都必须先做完 REST 查询，再 `login(true)` 重建会话后取页面（代码里由 `#freshPage()` 统一处理）。

---

## 1. 插件自身暴露的接口（前端 → 插件后端）

前缀 `/zentao/api`，需要请求头 `x-zentao-client: 1`。共 83 个路由，按功能分组：

### 1.1 基础与配置

| 方法 | 路径 | 作用 |
| --- | --- | --- |
| GET | `/boot-url` | 当前禅道地址（供前端拼外链） |
| GET | `/config` | 插件配置（只读、脱敏） |
| GET | `/settings` | 读取设置（含禅道地址/账号、CalDAV、日程同步、默认视图等） |
| POST | `/settings` | 保存设置 |
| GET | `/models` | 可用模型列表 |
| POST | `/model` | 切换模型 |
| GET | `/update/check` | 检查插件新版本 |
| POST | `/update/apply` | 安装新版本 |
| POST | `/update/import` | 手动导入更新包 |

### 1.2 项目 / 迭代 / 树

| 方法 | 路径 | 作用 |
| --- | --- | --- |
| GET | `/tree` | 左侧项目 + 迭代树 |
| GET | `/executions?id=` | 某项目的迭代列表 |
| GET | `/iterations` | 我可用的迭代（含成员反推） |
| GET | `/iteration-users?id=` | 某迭代可指派的人 |
| GET | `/execution-picker` | 「修改迭代」弹窗候选（只列进行中/未开始） |
| GET | `/execution-product?id=` | 迭代关联的产品 |
| POST | `/execution-create` | 新建迭代（内部会先查项目所属产品再提交 `products[]`） |
| POST | `/execution-status` | 迭代启动 / 挂起 / 关闭 |
| POST | `/execution-dates` | 修改迭代起止日期 |

### 1.3 任务（列表、字段、批量）

| 方法 | 路径 | 作用 |
| --- | --- | --- |
| GET | `/items?type=&executionId=` | 项目视图四个 tab 的行数据（story/bug/task/testtask/report） |
| GET | `/my-tasks` | 我的任务（日历用） |
| GET | `/team-tasks` | 全员任务（筛选/分页/排序，SWR 缓存） |
| POST | `/team-tasks/export` | 导出 Excel |
| POST | `/team-tasks/batch` | 批量改迭代/状态/指派人/截止日期，或批量删除 |
| POST | `/task-create` | 新建任务 |
| POST | `/task-rename` | 改任务名称 |
| POST | `/task-desc` | 改任务描述 |
| POST | `/task-deadline` | 改截止日期 |
| POST | `/task-priority` | 改优先级 |
| POST | `/task-module` | 改模块 |
| POST | `/task-assignee` | 改指派人 |
| POST | `/task-execution` | 迁移迭代 |
| POST | `/task-schedule` | 改起止时间与预计工时（日历拖拽） |
| GET/POST | `/task-status`、`/task-status-options` | 任务状态候选 / 改状态 |
| GET | `/task-assign-options` | 指派候选 |
| GET | `/task-execution-options` | 可迁移迭代候选 |
| GET | `/task-module-options` | 模块候选 |
| GET | `/task-detail` | 日历右侧任务详情（含子任务） |
| POST | `/task-delete` | 删除任务 |

### 1.4 子任务

| 方法 | 路径 | 作用 |
| --- | --- | --- |
| GET | `/task-subtasks?taskId=` | 子任务列表 |
| POST | `/subtask-create` | 新增子任务（含「父任务已有消耗」自动降级为独立任务） |
| POST | `/subtask-update` | 改子任务名称 |
| POST | `/subtask-done` | 勾选完成 / 取消完成 |
| POST | `/subtask-delete` | 删除子任务 |

### 1.5 需求

| 方法 | 路径 | 作用 |
| --- | --- | --- |
| GET | `/team-stories` | 全员需求（SWR 缓存） |
| GET | `/status-options` / `/story-status-options` | 需求状态候选 |
| POST | `/status` | 改需求状态（关闭/激活） |
| GET/POST | `/story-module-options`、`/story-module` | 需求模块候选 / 改模块 |
| GET | `/detail?type=story&id=` | 需求详情 |

### 1.6 BUG

| 方法 | 路径 | 作用 |
| --- | --- | --- |
| GET | `/team-bugs` | 全员 BUG（SWR 缓存） |
| GET | `/bug-status-options` | BUG 状态候选 |
| POST | `/bug-status` | BUG 激活 / 解决 / 关闭 |
| POST | `/bug-priority` | 改优先级 |
| GET/POST | `/bug-module-options`、`/bug-module` | 模块候选 / 改模块 |
| GET/POST | `/assign-options`、`/assignee` | 指派人候选 / 改指派人（需求与 BUG 共用） |
| GET | `/detail?type=bug&id=` | BUG 详情 |
| GET | `/meta` | BUG 元数据 |

### 1.7 团队聚合（仪表盘 / 小助理 / 燃尽图）

| 方法 | 路径 | 作用 |
| --- | --- | --- |
| GET | `/dashboard` | 仪表盘「我的待完成」+ 本周统计 |
| GET | `/team-iterations` | 迭代视图（含各类计数，SWR） |
| GET | `/team-brief` | 小助理数据（团队/个人口径、工时、燃尽图） |
| GET | `/burn?from=&to=` | 燃尽图区间数据 |

### 1.8 日历与日程同步

| 方法 | 路径 | 作用 |
| --- | --- | --- |
| GET | `/calendar-feed` | 生成/读取 ICS 订阅地址信息（token、本机/局域网地址、代理检测） |
| GET | `/calendar-feed/download` | 直接下载 ICS 文件 |
| POST | `/calendar-feed/regenerate` | 重新生成订阅密钥 |
| GET | `/local-calendars` | 列出本机 Mac 日历 |
| GET | `/caldav-status` | 日程同步状态（账户、来源、上次同步） |
| POST | `/caldav-test` | 测试 CalDAV 账户 / 本机日历 |
| POST | `/caldav-sync` | 立即同步（支持 dry-run） |

### 1.9 新建（按类型分发）

| 方法 | 路径 | 作用 |
| --- | --- | --- |
| POST | `/create` | 统一新建入口：`kind=story` → 新建需求（22.7 受限，见第 6 节）；`kind=bug` → 新建 BUG；`kind=testcase` → 批量新建用例 |

### 1.10 会话与其他

| 方法 | 路径 | 作用 |
| --- | --- | --- |
| POST | `/chat` | 小助理会话（意图识别、任务计划卡、批量操作） |
| POST | `/doc/parse` | 文档解析（粘贴需求/任务文本） |
| POST | `/transcribe` | 语音转写 |
| POST | `/story-image` | 需求描述里的图片上传（编辑器插图） |
| GET | `/assignments` | 指派提醒列表（轮询用） |
| POST | `/assignments/read` | 标记指派提醒已读 |
| POST | `/assignments/check` | 立即检查是否有新指派 |
| POST | `/assignments/delete` | 删除某条提醒 |
| GET/POST | `/project-emojis` | 项目图标 |

---

## 2. 禅道 REST API v1 使用清单

前缀统一为 `/api.php/v1/`，请求头 `Token: <token>`。

### 2.1 读

| 方法 | 路径 | 用途 | 调用方（插件内） |
| --- | --- | --- | --- |
| GET | `/projects?limit=100&page=N` | 项目列表（分页） | `projects` |
| GET | `/executions?limit=100&page=N` | 迭代列表（分页；**project 过滤参数无效**，需客户端过滤） | `#fetchAllExecutions`、`createExecution` |
| GET | `/executions/{id}` | 迭代详情（含 `products`） | `executionProduct`、`createExecution` |
| GET | `/executions/{id}/tasks?limit=100&page=N` | 某迭代任务 | `tasks`、`teamTasks`、`executionMembers`、`taskTeam` |
| GET | `/executions/{id}/bugs?limit=100&page=N` | 某迭代 BUG | `bugs`、`teamBugs` |
| GET | `/executions/{id}/stories?limit=100&page=N` | 某迭代需求（22.x 多为 0，需回退项目维度） | `stories`、`#buildTeamStories` |
| GET | `/executions/{id}/{kind}` | 迭代计数（stories/bugs/tasks/builds） | `teamIterations` |
| GET | `/projects/{id}/stories?limit=100&page=N` | 项目维度需求（22.x 主入口） | `stories` |
| GET | `/projects/{id}/bugs` | 项目 BUG（仪表盘用） | `dashboard` |
| GET | `/products/{id}/bugs?limit=100&page=N` | 产品维度 BUG | `productBugs` |
| GET | `/tasks` | 全局任务（22.x 权限受限，常为空） | `dashboard`、`myTasks`（兜底） |
| GET | `/tasks/{id}` | 任务详情（含 `children`） | `taskDetail`、`taskSubtasks`、`addSubtask` |
| GET | `/stories/{id}` | 需求详情 | `storyDetail`、`storyStatusOptions` |
| GET | `/bugs/{id}` | BUG 详情 | `bugDetail`、`bugStatusOptions`、`setBugStatus`、`#enrichBugStatuses` |
| GET | `/testtasks` | 测试单（22.x 常空） | `testTasks` |
| GET | `/user` | 当前登录人（角色、账号） | `teamBrief` |
| GET | `/users?limit=200` | 用户表（账号→姓名映射） | `#accountNames` |

### 2.2 写

| 方法 | 路径 | 用途 | 调用方 |
| --- | --- | --- | --- |
| POST | `/executions/{id}/tasks` | 新建任务（子任务的第 1 步也用它） | `createTask`、`addSubtask` |
| PUT | `/tasks/{id}` | 改任务任意字段：`name/desc/deadline/estStarted/estimate/module/assignedTo/pri/status/execution` | `renameTask`、`setTaskDescription`、`setTaskDeadline`、`setTaskPriority`、`setTaskModule`、`assignTask`、`setTaskSchedule`、`setTaskExecution`、`#changeTaskStatusRest`、`updateSubtask`、`setSubtaskDone`、`addSubtask` |
| DELETE | `/tasks/{id}` | 删除任务（软删） | `deleteTask`、`deleteSubtask`、`addSubtask`（清理失败残留） |
| POST | `/bugs` | 新建 BUG | `createBug` |
| PUT | `/bugs/{id}` | 改 BUG：`assignedTo`、`pri`、`module`、`resolution`（仅解决） | `assignItem`、`updateBugPriority`、`changeBugModule`、`resolveBug` |
| DELETE | `/bugs/{id}` | 删除 BUG（软删） | `deleteBug` |
| PUT | `/stories/{id}` | 改需求：`stage`、`assignedTo` | `changeStoryStage`、`assignItem` |
| DELETE | `/stories/{id}` | 删除需求（软删） | `deleteStory` |
| PUT | `/executions/{id}` | 改迭代：`status`、`begin`、`end` | `updateExecutionStatus`、`updateExecutionDates` |
| DELETE | `/executions/{id}` | 删除迭代 | `deleteExecution` |
| POST | `/tokens` | 换取 API token（账号密码登录） | `#apiToken` |

### 2.3 22.7 上的 REST 行为注意

- `/executions` 忽略项目过滤参数，返回全部迭代（按 `project` 字段客户端过滤）。
- `/tasks` 全局接口在本账号下返回空体，任务必须按迭代取。
- `PUT /tasks/{id}` 支持一次改多个字段；`execution` 可改但 `project` 不会跟着变，所以「迁移迭代」只能选同项目的迭代。
- `PUT /bugs/{id}` 只能改字段，**不能改状态**（激活/关闭/解决见第 3 节）。
- `DELETE` 均为软删，列表需自行过滤 `deleted === true`。
- 列表接口的 `assignedTo`/`resolvedBy` 多为账号字符串，姓名需用 `/users` 映射后回填。

---

## 3. 禅道 22.x 页面 / 表单接口（`/index.php`）

这些动作 REST 不提供或不可用，走新版页面：先 `GET` 页面拿 `uid`（与会话绑定），再 `POST` 同一路径。

| 方法 | 路径 | 用途 | 关键字段 |
| --- | --- | --- | --- |
| GET/POST | `/index.php?m=user&f=login` | 网页登录（取 `verifyRand`、提交账号密码） | `account`、`password`、`verifyRand`、`keepLogin` |
| GET | `/index.php?m=my&f=index` | 登录状态探测 | — |
| GET/POST | `/index.php?m=bug&f=activate&bugID={id}` | BUG 激活 | `uid`、`assignedTo`、`comment` |
| GET/POST | `/index.php?m=bug&f=close&bugID={id}` | BUG 关闭 | `uid`、`resolution`、`comment` |
| GET/POST | `/index.php?m=bug&f=resolve&bugID={id}` | BUG 解决 | `uid`、`resolution`、`resolvedBuild`、`comment` |
| GET/POST | `/index.php?m=story&f=create&productID=&branch=&moduleID=&storyID=&objectID=&objectType=&type=story` | 新建需求（见 6.1 限制） | 页面默认字段 + `title`、`spec` |
| GET/POST | `/index.php?m=story&f=close|activate&storyID={id}` | 需求关闭 / 激活 | `uid`、`comment`（有时需 `closedReason`） |
| GET/POST | `/index.php?m=story&f=create`（同上）用于图片上传前置 | 编辑器插图 kuid | — |
| GET/POST | `/index.php?m=execution&f=create&projectID={id}` | 新建迭代 | `uid`、`project`、`name`、`code`、`begin`、`end`、`days`、**`products[]`（必填，否则服务端 implode 报错）** |
| GET/POST | `/index.php?m=execution&f=start|suspend|close&executionID={id}` | 迭代启动 / 挂起 / 关闭 | `uid`、`realEnd`（关闭时补当天）、`comment` |
| GET/POST | `/index.php?m=project&f=start|suspend|close&projectID={id}` | 项目启动 / 挂起 / 关闭 | `uid`、`realEnd`（关闭时补当天）、`comment` |

> 页面表单的 `uid` 与会话绑定；顺序必须是「先取数据（REST）→ 重新登录 → 取页面 uid → 提交」，否则会出现「提示保存成功但未生效」或「登录已超时」。

---

## 4. 旧版页面接口（仅兜底，16.x 及更早版本实际生效）

| 页面 | 用途 | 调用方 |
| --- | --- | --- |
| `/user-login.html`、`/user-refreshRandom.html` | 旧版登录 | `login` |
| `/project-browse-0-all.html` | 项目列表 | `projects`（REST 失败时） |
| `/execution-story-{id}.html` | 迭代需求列表 | `stories` |
| `/projectstory-view-{id}.html` | 需求详情 / 状态动作 | `storyDetail`、`storyStatusOptions` |
| `/bug-view-{id}.html` | BUG 详情 | `bugDetail` |
| `/bug-edit-{id}.html` | BUG 模块候选 / 改模块 | `bugModuleOptions`、`changeBugModule` |
| `/task-view-{id}.html` | 任务可用动作 | `taskActions` |
| `/task-edit-{id}.html` | 任务表单字段 / 可迁移迭代 | `tasks`、`taskExecutionOptions` |
| `/story-create-1-0-0-0.html`、`/file-ajaxUpload-{kuid}.html` | 编辑器图片上传 | `uploadEditorImage` |
| `/testcase-create-{productId}-0-0--0-{storyId}.html` | 新建测试用例 | `createTestcase` |
| `/testreport-view-{id}.html` | 测试报告详情 | `testReports` |
| `/bug-{activate|close|resolve}-{id}.html`、`/story-{close|activate}-{id}.html` | 旧版状态表单 | 状态类方法兜底 |
| `/project-{action}-{id}.html`、`/execution-{action}-{id}.html` | 旧版项目/迭代状态 | 状态类方法兜底 |

这些路径在 22.7 上会 302 到首页，插件只在 REST/新版表单返回 404/405 时才访问它们。

---

## 5. 登录与会话（`lib/zentao.js`）

1. `GET /index.php?m=user&f=login`（旧版回退 `/user-login.html`）→ 取 `verifyRand` 与表单 action。
2. `POST` 登录表单（`account`/`password`/`verifyRand`）→ 保存 cookie；失败时区分「账号被临时锁定」（`ZT_LOCKED`）与普通失败（`ZT_LOGIN`）。
3. 会话超时检测：响应含登录表单（`id="loginForm"` / `name="account"`）即视为掉线，自动重新登录重试一次。
4. REST token：`POST /api.php/v1/tokens {account,password}` → 20 分钟内复用；401 时重取并重试一次。

---

## 6. 22.7 上的已知限制

1. **新建需求**：22.7 服务端表单存在 PHP 报错（`array_filter(): Argument #1 must be of type array, null given`），`POST /stories` 也返回 200 空体 → 插件直接提示「当前禅道版本不支持通过接口新建需求，请到禅道页面手动新建」。
2. **测试单 / 测试报告**：无 REST 接口（`testtasks` 全局接口 200 空体、`executions/{id}/testtasks` 与 `testreports` 均 404），旧页面 302 → 列表为空。
3. **模块列表**：无模块 REST；模块候选只能从已有任务/需求/BUG 里反推，无法列全量。
4. **迭代成员**：`executions/{id}/members` 空、`projects/{id}/members` 404 → 成员由「该迭代任务的指派人」反推。
5. **需求归属**：22.x 需求是项目维度，迭代视图的需求数需按项目统计。

---

## 7. 如何复核这份清单

- 静态：`lib/zentao.js` 中所有 `#apiRequest('METHOD', path)`、`#page/#freshPage/#cachedPage(path)`、`this.get/post/request(path)` 即禅道调用点；`index.js` 中 `path === '...'` 即插件自身路由。
- 动态（本项目实际用过的方式）：包装 `client.request` 记录 `method + path`，逐个调用公开方法输出 PASS/FAIL 与是否命中旧版 `.html`；写接口用探针数据（任务/BUG/迭代）验证后立即删除。
- 审计脚本思路保留在 `/tmp/audit-probe.mjs`（只读）与 `/tmp/audit-write2.mjs`（增删改查），可按需重跑。
