# Changelog

所有重要变更记录在此。版本号遵循 [SemVer 2.0.0](https://semver.org/lang/zh-CN/)，单一版本源为 `VERSION`，由 `scripts/version.mjs` 同步至 `diagram-flow`、`diagram-flow-server`、`e2e` 三个包；发布标签格式为 `ywcs-v<version>`。

## [Unreleased]

## [0.7.0] - 2027-01-02

> α 批次（M1 用户体系与强认证）；β 批次（M2 编辑锁 / Presence）；β2 批次（M3 保存冲突增强 / 用户管理与改密前端 UI）；γ 批次 M4 多实例 / M5 遗留项排后续。
>
> **交付口径：单实例**。客户无多实例要求，本版按单后端进程交付与验证（`file` / `sqlite` / `postgres` 任一驱动单实例运行）；多实例（多进程 + 负载均衡）因登录会话为进程内存储会登录态漂移，本版不支持，排后续版本。

### 新增（M1 用户体系与强认证）
- **用户表三驱动持久化**：`users` 存储（file `data/users.json` / sqlite `users` 表 / pg `users` 表同契约：username 唯一主键、passwordHash、role、createdAt/createdBy），方法 `listUsers / getUserByUsername / createUser / updateUserPassword / updateUserRole / deleteUser / getUserAuth`（登录版含哈希，不越出存储层），纳入三驱动契约单测。
- **登录会话（Bearer）**：`POST /api/auth/login`（错密码 401 + `auth.login.failed` 审计）、`POST /api/auth/logout`（会话失效）、`GET /api/auth/me`（含 auth off 时匿名态探测）。scrypt 密码哈希（随机盐、timingSafeEqual 校验、未知格式拒绝而非静默放行）；进程内会话表滑动续期，TTL 由 `SESSION_TTL_HOURS` 配置（默认 12h）。
- **角色与路由鉴权**：三级角色 `admin`（用户管理）/ `engineer`（编辑、保存、发布、凭据）/ `operator`（监控、报警确认、搁置、历史）；写路由按角色守卫（未登录 401、角色不足 403），只读 GET 放开；最后一个 admin 不可删除/降级（409）。
- **首次启动引导 admin**：无用户时惰性创建（首次登录触发），密码 `YWCS_ADMIN_PASSWORD` 可配（缺省 admin123，启动日志提示）。
- **审计 actor 切换会话身份**：auth 开启时 ack/shelve 等审计 actor 恒为会话用户名，`body.by` / `X-Actor` 不再可覆盖；登录成功/失败/注销写 `auth.login / auth.login.failed / auth.logout` 审计，用户增删与改密写 `user.*` 审计。
- **前端登录**：全局登录弹窗（任意页面 API 401 自动弹出；登录/当前身份/注销），Bearer 令牌接入两个 API 封装（alarms / storage/remote）；已登录时操作员名恒用会话身份（legacy localStorage 仅未登录回退，兼容期一版）。
- **开关与兼容**：`YWCS_AUTH=on` 启用；本批次默认 off（存量部署与既有 e2e 零影响），默认翻转排 0.7.0 后续批次。

### 新增（M2 编辑锁 / Presence，β 批次）
- **编辑锁三驱动持久化**：`edit_locks` 存储（file `data/locks/<drawingId>.json` / sqlite `edit_locks` 表 / pg `edit_locks` 表同契约：`drawing_id` 主键、holder、role、acquiredAt、expiresAt），方法 `getEditLock / acquireEditLock / renewEditLock / releaseEditLock`；TTL 由 `EDIT_LOCK_TTL_SECONDS` 配置（默认 120s），过期锁读取路径惰性失效；同 holder 重复获取视为续期，他人持锁 409 回传 holder/role/acquiredAt。
- **锁路由与权限**：`GET/POST/DELETE /api/drawings/:id/edit-lock`。`YWCS_AUTH=on` 时 acquire/renew/release 限 `engineer+`（`operator` 403），`takeover` 限 `admin` 并写审计 `drawing.lock.takeover`（detail `{ holder, from }`）；错误响应透传 `details` 供 409 回传持锁人。`YWCS_AUTH=off` 时匿名锁空转（`anonymous` 同 holder 不互斥），存量部署零影响。
- **前端编辑锁**：新增 `services/editLock.ts`（获取 / 30s 心跳续期 / 页面卸载 `keepalive` 释放 / 接管）；`Header.vue` 编辑器打开服务端图纸自动加锁，他人持锁显示横幅并**软只读**（拦截「保存到服务端」「发布当前版本」并提示）；`admin` 显示「接管编辑」按钮。核心画布无全局只读 API，真正防覆盖写仍由 `baseVersion` 乐观锁兜底。
- **文档**：操作手册新增 4.11「编辑锁与协同」；验收清单新增 D9。

### 新增（M3 保存冲突增强，β2 批次）
- **409 冲突差异摘要**：`baseVersion` 过期时保存接口返回 409，响应体带 `serverVersion`、`baseVersion` 与 `diff`——按 pen id 对比**服务端当前版相对用户基线版**的图元/连线增删改计数及样例（每类最多 5 个），回答「服务端在你之后改了什么」。差异计算抽为纯函数 `diagram-flow-server/lib/drawing-diff.mjs`（`summarizeDrawingDiff(newer, older)`），三驱动（file / sqlite / postgres）同契约。
- **连线判定口径**：`isLinePen` 仅按 `pen.type`（`line / polyline / curve / bezier / orthogonal / mind`）判定，不依赖运行态才有的 `anchors` 字段；摘要两侧均为服务端已落库数据，避免浏览器运行态派生字段把未改图元误判为「修改」。
- **强制覆盖**：`PUT /api/drawings/:id` 支持 `{ force: true }` 越过 `baseVersion` 校验，实际覆盖时返回 `overwrittenVersion` 并写审计 `drawing.save.overwrite`（detail 含 `overwrittenVersion / baseVersion / version`）；正常保存仍写 `drawing.update`。路由权限不变（`engineer+`，`operator` 403）。
- **前端冲突弹窗**：`services/http.ts` 新增 `ApiError`（保留 `status` / `body`），`updateRemoteDrawing` 支持 `force`；保存遇 409 弹出冲突弹窗，展示服务端版本与差异摘要，提供「拉取最新（放弃我的改动）」与「以我的版本覆盖」两个动作。
- **文档**：操作手册新增 4.12「保存冲突处理」；验收清单新增 D10；e2e README 新增 A20。

### 新增（用户管理与改密前端 UI，β2 批次）
- **账户弹窗**：顶栏新增账户入口（`account-btn`）：未登录打开登录框，已登录打开账户弹窗（`AccountDialog.vue`）。所有角色可自助改密（≥6 位、二次确认一致）；`admin` 额外可见「用户管理」区：列表、新建（用户名/初始密码/角色）、改角色、重置密码、删除（二次确认），删除最后一个 admin 被服务端 409 拦截并原样提示。
- **服务封装**：新增 `services/users.ts`（`listUsers / createUser / deleteUser / updateUserRole / setUserPassword`）；`services/auth.ts` 导出全局 `loginDialogVisible / accountDialogVisible / openLoginDialog() / openAccountDialog()`，`LoginDialog.vue` 改用共享开关，`App.vue` 统一挂载两个弹窗；运行页报警条操作员入口已登录时改为打开账户弹窗。
- **文档**：操作手册新增 4.13「账户与用户管理界面」；验收清单新增 D11；e2e README 新增 A21。

### 修复
- **打开图纸后 1s 内保存会把图元重复写出一份**：`meta2d.open()` 将 `this.data.pens` 的置空放在 `setTimeout(..., 1000)`，而 `getData()` 又在克隆的 `this.data` 上继续 push `penMap`，打开后 1 秒窗口内 `getData()` 返回「旧数据 + 实时数据」双份图元。现 `getData()` 先清空 `data.pens` 再灌入 `penMap`（`penMap` 为实时最新数据），并在冲突 e2e A20-3 中加回归断言。

### 其他
- **部署口径（单实例交付）**：0.7.0 按单个后端进程交付与验证（`file` / `sqlite` / `postgres` 单实例运行，进程支持 SIGINT/SIGTERM 优雅关闭）；登录会话为进程内存储，多实例（多进程 + 负载均衡）会出现登录态漂移（401），本版不支持，M4 多实例会话共享与 M5 遗留两项排后续版本。操作手册 2.3 / 4.6 / 已知限制与验收清单 E 组同步标注。
- **仓库行尾归一化为 LF**：新增 `.gitattributes`（`* text=auto eol=lf`，`*.bat` / `*.cmd` 预留 CRLF），42 个 CRLF + 4 个混合行尾文本文件统一转 LF。纯行尾改动、无逻辑变更（`git diff --ignore-cr-at-eol` 仅剩 `.gitattributes`），消除 Windows 检出产生的「仅行尾符」diff 噪声。

### 验证
- 服务端单测新增 `auth.test.mjs`：哈希/规范化/会话 TTL、三驱动 users 契约、HTTP 鉴权全链（401/403/审计 actor/最后 admin 保护/注销失效），含 PostgreSQL 实库。
- 服务端单测新增 `edit-lock.test.mjs`：规范化/TTL 判定、三驱动 `edit_locks` 契约（获取/冲突/续期/过期/释放/接管）、HTTP 角色矩阵 + 409 holder + 接管审计 + auth off 匿名兼容，含 PostgreSQL 实库。
- E2E 新增 `auth-e2e.mjs`（A18，纳入默认回归）：UI 401 自动弹窗 → op1 登录 → 历史归档写通 → 角色矩阵 → 审计 actor → 注销失效；`YWCS_ADMIN_PASSWORD` 引导与默认密码拒绝。
- E2E 新增 `lock-e2e.mjs`（A19，纳入默认回归）：eng1 加锁 → eng2 编辑器横幅 + 保存被拦截（版本不变）→ admin UI 接管 + 审计 → 接管后保存恢复 → 被接管方 409 → 释放后锁为空。
- 服务端单测新增 `save-conflict.test.mjs`（6 项）：`summarizeDrawingDiff` 纯函数（键序无关、样例上限、`isLinePen`）、三驱动 409 摘要/force 覆盖/匹配时不记覆盖/legacy 调用、HTTP 409 摘要与 operator 403、覆盖审计 `drawing.save.overwrite`。
- E2E 新增 `conflict-e2e.mjs`（A20，纳入默认回归，8 项）：准备 v1/v2 → API 409 摘要 → eng1 打开 v2（`getData()` 图元不重复）→ 他端推进 v3 → 保存弹冲突窗（serverVersion=v3 + 摘要 图元 1/1/0、连线 1/0/0）→ 强制覆盖 v3→v4 + 审计 → 再冲突选「拉取最新」版本保持 v5。
- E2E 新增 `users-e2e.mjs`（A21，纳入默认回归，8 项）：admin 账户弹窗 → UI 新建/改角色/重置密码 → operator 视角无用户管理区 → UI 删除用户 → 删除最后 admin 被 409 拦截 → 自助改密。
- 版本 0.7.0（VERSION + 三包）。
- 行尾归一化：索引 eol 分布 `i/lf 433 / i/-text 34 / i/none 7`（CRLF 与 mixed 均为 0）；归一化前后树级 `--ignore-cr-at-eol` 差异仅 `.gitattributes`；`node scripts/version.mjs check` PASS。

## [0.6.0] - 2027-01-02

### 新增（批次 C：P1-7 / P1-8 / P2 shelve）
- **报警历史分页与快捷时间**（P1-7）：`alarm-events` 查询支持 `offset` 分页（三驱动统一 `startedAt DESC` 排序口径，file 驱动补齐排序修复）；报警面板历史页新增分页条（每页 50 条、总数显示）与「今天 / 最近24h」快捷时间项。
- **点位 name(key) 显示与操作员身份**（P1-8）：趋势点位下拉、报警列表显示 `name（key）`（linkMonitor 点位元数据补 name 字段）；确认人去硬编码——运行页可设置操作员名（localStorage 记忆，默认 `operator`），确认/批量确认/搁置审计统一落该名字。
- **报警搁置 / 恢复**（P2，ISA-18.2 shelve）：点位级搁置（dsId+pointKey），搁置期间不触发新事件、活动列表灰显、未确认计数与报警条闪烁排除；后端三驱动持久化（file `shelves.json` / sqlite `alarm_shelves` 表 / pg `alarm_shelves` 表）+ 3 条 API（列表/搁置/解除）+ `alarm.shelve` / `alarm.unshelve` 审计；默认 8h 自动到期（`SHELVE_TIMEOUT_HOURS` 环境变量可配，0=不过期），过期条目读取路径惰性剔除。
- **comm/offline 报警去抖**（P2 捎带）：`commAlarm.minDurationMs` 与 offline 报警 `minDurationMs` 生效——超时/静默持续该毫秒数才生成事件，防链路抖动误报。

### 修复
- sqlite `ackAlarmEvent` 二次调用 `Date.now()` 导致首次返回的 `ackAt` 与落库值可能相差 1ms（幂等断言边界缺陷）。
- file 驱动 `listAlarmEvents` 缺 `startedAt DESC` 排序（乱序写入时与 sqlite/pg 结果不一致），统一三驱动分页口径。

### 验证
- 服务端单测三驱动全绿（新增 offset 分页、shelve 持久化/去重/解除/审计契约）；alarm-e2e 新增 A16（分页翻页无重叠）/ A17（搁置全链路：搁置期间不触发 → 解除恢复 → 审计留痕）。

## [0.5.0] - 2027-01-02

### 新增（批次 C 起步：P1-6 图库符号状态化）
- **工业图库符号状态化**：18 个状态语义明确的符号（离心泵/管道泵/潜污泵/电机/风机/轴流风机/空压机/搅拌器、8 类阀门、锅炉、指示灯）内置「停止/运行/故障」三态 SVG 变体——运行=绿、故障=红、停止=默认色（阀门口径：0=关闭、1=开启、2=故障）。图库面板对状态符号标注「三态」角标。
- **插入即带状态绑定槽**：状态符号拖入画布自动携带 `symbolStates` 三态图与 `symbolState` 属性绑定槽，编辑器「属性绑定」面板选数据点即完成绑定；选中状态符号时显示映射说明（0/关/停=停止、1/开/运=运行、2/故障=故障，可在图元 `symbolStateMap` 自定义）。
- **运行态换图服务**（`symbolState.ts`）：订阅 `rawValueUpdate` 原始值旁路按点位驱动换图（`setValue` 改 image，core 自动加载），面向数据点、与图元其他绑定解耦；图元分批进入自动重建索引（与 linkMonitor 口径一致）；页面打开用报警引擎最近值缓存做初始同步，避免点位长期无变化时停留在默认态；仅运行模式生效，编辑器画布不受影响。
- E2E 新增 A15：MQTT 发布 1/2/0 断言状态符号三态换图，且不产生报警事件干扰。

## [0.4.0] - 2027-01-02

### 新增（批次 B：P1-1 ~ P1-5）
- **数据源级通信故障报警（P1-1）**：数据源新增 `commAlarm` 配置（启用/级别/自定义文案，编辑器数据源面板可视化配置）；运行态数据源超过看门狗阈值未收到数据时产生 `comm` 类型报警事件（`pointKey=dsId`），恢复上线自动清警；报警事件生命周期（触发→确认→恢复）与既有点位报警完全一致。对标 Ignition 设备连接报警。
- **报警批量确认（P1-2）**：报警面板新增「全部确认」，一键确认全部未确认事件（实时 + 本轮已恢复），逐条写服务端审计。
- **趋势实时追加模式（P1-3）**：趋势弹窗新增「实时」开关（默认关），开启后按 5s 周期刷新当前时间窗（1h/8h/24h），实时/历史双模式对标组态王。
- **趋势十字光标与 hover 读数（P1-4）**：图表区 hover 显示竖向虚线光标 + 各序列取值圆点 + 浮动读数框（时间 + 各序列 label: value，靠近右缘自动翻转）。
- **趋势 Y 轴模式（P1-5）**：单轴 / 双轴 / 归一化三选一。双轴自动将布尔型（0/1 状态量）序列分配到右轴并标注「右轴」；归一化按各序列自身量程映射 0~100%，解决状态量与模拟量混画互相压扁。
- 服务端 `ALARM_TYPES` 新增 `comm`，三驱动单测覆盖 comm 事件全生命周期（写入/确认/恢复）。

### 修复
- 修复报警引擎停止时事件解绑错误（订阅 `rawValueUpdate` 却解绑 `valueUpdate`，热更新重启后监听器残留）。
- 修复 comm 事件 flush 后本地 id 未同步替换为服务端 id 的缺陷（该缺陷会导致通信故障恢复后 `endedAt` 永不落库，E2E A14 覆盖）。

## [0.3.1] - 2027-01-02

- **报警/历史与图元绑定解耦（P0）**：通信 Worker 新增数据点原始值旁路（`rawValueUpdate` 事件），报警评估与历史归档面向数据点而非画面元素——未绑定图元的点位也能正常报警与归档。
- **历史容量与保留策略可配置（P0）**：新增 `HISTORY_POINTS_CAP`（默认 200000 条/图纸）与 `HISTORY_RETENTION_HOURS`（默认 720h）环境变量；文件驱动改为 JSONL 追加 + 惰性压实，三驱动统一清理口径；`/history` 查询返回 `oldest/newest` 数据边界，趋势弹窗超出边界时明示数据缺口。
- **critical 报警视觉升级（P0）**：报警条按最高级别取色，critical 红色 + 闪烁（尊重 `prefers-reduced-motion`）；新增可选声音提示（默认关，面板开关，localStorage 记忆）。
- E2E 新增无绑定点位报警与归档用例（A3/A6b/A9 扩展为 3 点位全生命周期）。

## [0.3.0] - 2027-01-02

### 新增
- **报警引擎**：点位级报警定义（高限/低限/超范围/状态量/数据静默，支持级别、恢复死区、触发去抖、自定义文案），运行页实时评估；报警条按级别显示未确认计数；报警面板实时列表 + 确认 + 历史查询 + CSV 导出；确认动作写审计（`alarm.ack`）。
- **历史归档与趋势曲线**：数据源级归档开关与间隔（变化才记），后端三驱动历史点位存储（同 key+t 幂等、容量封顶）；运行页趋势弹窗（多点位叠加 SVG 折线、1h/8h/24h 范围、CSV 导出）。
- **工业图库**：编辑器图形面板新增「工业图库」分组，内置 32 个内联 SVG 符号（泵/阀/电机/风机/水箱/换热器/仪表/管道等），拖拽插入、无外部资源依赖。
- 后端 API：报警事件（POST/查询/确认/恢复）、历史点位（批量写入/时间范围查询），file/sqlite/postgres 三驱动同契约并纳入单测。
- 新增 `alarm-e2e`（真实 MQTT 超限→报警→UI 确认→后端落库→恢复→历史归档→趋势渲染→图库），纳入默认回归。

## [0.2.0] - 2027-01-01

- 新增内置换热站工艺示例一键载入与快捷键弹窗，修复帮助菜单失效项
- 新增数据源「测试连接」真实协议探测（MQTT/IOT/WebSocket/HTTP/SSE/SQL，超时与凭据掩码、探测客户端独立释放）
- 新增点位表 CSV 导入（文件/粘贴、模板下载、解析预览、追加/合并/覆盖、非法 key 与类型回退校验）

## [0.1.0] - 2027-01-01

首个可交付基线（YWCS 组态设计器）。

### 新增
- 自有品牌 `YWCS 组态设计器` 与关于对话框上游 MIT 归属声明；随附 `LICENSE`、`NOTICE`、`THIRD-PARTY-NOTICES.md`。
- 图纸级数据源与点位管理、图元级「数据」面板、数值/颜色绑定与多条件触发器；换热站示例工艺图。
- 真实 MQTT 全链路（Broker → Worker → 画布）、运行页凭据注入、链路 HUD、断线超时置灰、自动重连与单点位静默。
- 导出脱敏、独立凭据库与 AES-256-GCM 静态加密（`CREDENTIAL_KEY`），旧明文自动迁移。
- 后端三驱动存储（file / sqlite / postgres）、`site` 归属、审计日志、乐观锁与同图并发串行、版本历史与发布元数据、发布热更新轮询与回滚。
- 接口鉴权（`API_TOKEN`）、后端仅监听 `127.0.0.1:3100`、操作手册与验收清单。
- 工程化验证：GitHub Actions CI 全绿、50×200 压测、HTTPS/WSS + `/hmi/` 子路径部署演练、三驱动备份恢复演练、验收清单本机预检与客户签认精简清单。

### 已知限制
详见 `docs/diagram-flow/验收清单.md` E 组与 `outputs/客户验收签认清单.md`。
