# 禅道 AI 工作台

把 [禅道 ZenTao](https://www.zentao.net/) 和 DeepSeek Harness 连起来的项目工作台。左侧浏览项目/迭代，中间看仪表盘与任务日历，右侧直接用 DeepSeek 对话查询、录入和修改禅道数据。

![仪表盘](assets/screenshots/dashboard.png)

> **兼容性**：本版针对**禅道开源版 22.7**做了完整适配与接口审计（读写全部走 REST，旧版 `xxx.html` 页面仅作兜底）；16.x 及更早版本仍可正常使用（自动回退到页面接口）。

## 功能

- **项目 / 迭代树**：置顶、拖拽排序、搜索、展开/收起、显示进行中或全部。
- **工作台列表**：研发需求、BUG、任务、测试单、测试报告；支持列宽/列序、行内改状态、指派、优先级、模块、截止日期，以及「只看我」；列表顶部空白处可拖动窗口，筛选项超过 2 个的下拉支持多选。
- **任务日历**：周/月/日视图，双击空白新建任务后立即出现在日历中；新建任务标题输入框支持回车提交；选择过去日期新建任务时自动把预计开始日期调整到不晚于截止日期。日视图提供 08:00–24:00 时间轴，可拖动任务改时间、拉伸上下边缘改工时（15 分钟粒度），并同步禅道任务日期与预计工时；打开当天视图时，非 15 分钟整倍数的旧工时（如 4.8 小时）会按最近一刻钟归一化并写回禅道；右侧详情可直接改指派人、迭代和描述。
- **周/月视图**：双击空白新建任务，拖动任务改截止日期（拖到更早日期时同步提前预计开始日期），同日任务可拖动排序；可隐藏周末和法定节假日，已完成任务统一排在当天列表最后。
- **任务状态**：日历任务支持勾选完成，月视图新增完成勾选框，周/月视图均可取消完成回到进行中，右键可切换未开始、进行中、已完成、已暂停、已取消、已关闭；暂停/取消任务置灰并显示 ❌。
- **批量建任务**：粘贴多行任务标题，按关键词自动匹配进行中的迭代，逐条确认/修改迭代、指派人、截止日期后一次创建。
- **DeepSeek 会话**：录入需求/BUG、批量建需求、改状态、新增迭代、粘贴图片解析；支持 DeepSeek 直连或使用 DSH 当前模型；悬浮窗支持调用内置禅道工具、DSH 已配置的 MCP 工具和本机禅道 CLI。
- **全员任务**：跨迭代汇总、成员/状态/截止日期/迭代筛选、行内编辑、批量修改、Excel 导出。
- **一句话添加待办**：支持自然语言日期/时间（今天、明天、下周、下个月等）和多行粘贴，默认指派自己、迭代「其他_001」、优先级 P3。
- **左侧导航与默认视图**：仪表盘 / 日历 / 项目 / 迭代 / 任务 / 需求 / BUG 常驻左侧蓝色导航，可拖拽调整宽度（最窄 260px）、窗口变窄时左树自动收起；可在设置中指定默认打开的视图，仪表盘和全员任务不展示项目树。
- **仪表盘卡片**：今日任务、延期任务、当日完成任务排行榜对所有角色可见；排行榜每人显示可点击的「已完成 / 已关闭」，按两项合计排名并显示合计；卡片可拖拽排序、拖拽调整大小、显示/隐藏和恢复默认，布局自动保存，滚动条仅在滚动时显示（会话气泡和助手固定）。
- **今日待办提醒**：DSH 启动后提示今天到期和已逾期的未完成任务，可在设置中关闭。
- **数字探索小助理**：仪表盘顶部。高层管理看到团队口径（按工作日自动切换本周 / 上周 / 本月 / 上月 / 昨天），普通成员看到自己的口径（昨天完成的任务、关闭的研发需求与 BUG，今天待办 / 今天到期 / 已过期）；文案里的数字可点击，直达对应视图并带上筛选；点助手形象会换一句情绪话术，不影响数据展示。
- **时间点提醒**：工作日 12:00 前提醒上午完成量、13:30 提醒下午剩余任务/BUG/需求、19:00 提醒当天完成量并整理明日待办。
- **趋势图**：本周关闭 BUG 数量、本周关闭研发需求数量、本周完成任务数量三张按天折线图（只统计当天、不累加）；高层管理看到团队口径，普通成员不显示；点击圆点可跳转列表并筛选。
- **BUG 视图**：独立的 BUG 列表，按状态 / 指派人 / 迭代 / 解决时间 / 标题筛选，解决人取自禅道「由谁解决」；状态列可直接点击修改。
- **一键返回**：从仪表盘数字跳进列表后，顶部会出现蓝色「返回」，点一下回到来源视图并清掉带过去的筛选。
- **自动更新**：插件内检查新版本并提示安装。

> 以下截图使用示例数据。

![迭代视图](assets/screenshots/iterations.png)

![日历视图](assets/screenshots/calendar.png)

![全员任务](assets/screenshots/team-tasks.png)

![研发需求](assets/screenshots/stories.png)

![BUG 视图](assets/screenshots/bugs.png)

## 环境要求

| 依赖 | 说明 |
| --- | --- |
| DeepSeek Harness | 需要支持 bundle + client 插件的桌面版 |
| 禅道 | **禅道开源版 22.7（已在真实库上完成增删改查审计）**；同时兼容 16.x 及更早版本。接口层优先使用 REST API v1（`/api.php/v1/...`），旧版页面接口仅作回退 |
| Node.js / pnpm | DSH 自带 Node；源码安装时 profile 需要 pnpm |
| SenseVoice（可选） | 语音输入依赖 DSH 的 speech-to-text 插件；未安装不影响其它功能 |

### 22.7 上的已知限制

- **测试单 / 测试报告**：22.7 不提供对应 REST 接口，旧页面地址会 302 到首页，列表暂时为空。
- **模块列表**：22.7 没有模块 REST 接口，模块只能继承已有值。
- 其余功能（项目/迭代/任务/需求/BUG 增删改查、仪表盘、日历、日程同步、批量操作）均已在 22.7 实测通过。

## 安装

### 通过 dsh-market / 插件市场

在 dsh-market 中搜索「禅道 AI 工作台」或 `dsh-zentao-workbench`，点击安装，重启 DeepSeek Harness。

### 直接安装 GitHub 仓库

```bash
dsh plugin --profile desktop add github:shuzitansuo/dsh-zentao-shuzitansuo
```

安装后重启 DeepSeek Harness，左侧会出现「禅道 AI 工作台」。

## 首次配置

安装后在插件设置中填写：

- 禅道地址（不要以 `/` 结尾）
- 禅道账号 / 密码
- 可选：DeepSeek API Key（不填则使用 DSH 当前模型）

也可以直接编辑 profile 里的 `cordis.patch.yml`：

```yaml
- insert:
    - id: zentao-workbench
      name: dsh-zentao-workbench
      config:
        baseUrl: 'http://你的禅道地址:端口'
        account: '你的账号'
        password: '你的密码'
        chatMode: custom
```

**不要把真实密码或 API Key 提交到公开仓库。** 仓库里的 `cordis.patch.yml` 只提供占位配置。

## 配置项

| 配置 | 默认 | 说明 |
| --- | --- | --- |
| `baseUrl` | — | 禅道地址，如 `http://192.168.1.10:8080` |
| `account` / `password` | — | 禅道登录账号，只保存在本机 |
| `showClosed` | `true` | 左树是否显示已关闭项目/迭代 |
| `chatMode` | `custom` | `custom` = 插件三栏聊天；`native` = 使用 DSH 原生会话 + agent tools |
| `assignmentWatch` | `true` | 轮询「我的 Bug/需求」做指派提醒（只读） |
| `assignmentIntervalMs` | `60000` | 指派提醒轮询间隔（毫秒） |
| `updateUrl` | 空 | 更新清单 JSON 地址；留空则「检查更新」提示未配置 |
| `deepseekApiKey` | 空 | DeepSeek 直连 Key；也可用环境变量 `DEEPSEEK_API_KEY` |
| `deepseekBaseUrl` | `https://api.deepseek.com` | DeepSeek API 地址 |
| `deepseekModel` | `deepseek-chat` | 直连模型，可改为 `deepseek-reasoner` |
| `zentaoCliPath` | 空 | 可选：自定义禅道 CLI 脚本路径；默认读取本机已安装的禅道技能脚本 |
| `zentaoCliPython` | 空 | 可选：自定义 Python 路径；默认使用本机 Python |

## 更新

插件通过 `latest.json` 检查更新；新版本下载后由宿主替换插件文件，用户自己的 `cordis.patch.yml` 不会被覆盖。

## 开发

```bash
git clone https://github.com/shuzitansuo/dsh-zentao-shuzitansuo.git
cd dsh-zentao-shuzitansuo
```

把本目录以 `link:` 方式加入 DSH profile 的 `dependencies` 和 `dsh.profile.bundles`，然后重启 DeepSeek Harness。插件是无构建步骤的 ESM：`client.js` 是前端，`index.js` + `lib/` 是宿主侧。

## 许可证

MIT
