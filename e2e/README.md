# diagram-flow 端到端回归与压测套件

真实链路、不 mock 任何协议层：Aedes MQTT Broker + mqtt.js 发布端 + 图纸后端 + 浏览器 Worker（MQTT over WebSocket）+ 无头 Chrome（CDP 驱动 UI 与画布断言）。

## 前置

1. 已构建前端：`pnpm --filter diagram-flow build`（产物 `diagram-flow/dist`）
2. 已安装依赖：`pnpm install`（本目录已在 pnpm workspace 中）
3. 本机有 Chrome / Chromium；找不到时用 `CHROME_PATH=/path/to/chrome` 指定

## 运行

```bash
cd e2e
npm test                 # 默认功能套件：e2e / delivery-e2e / link-e2e / hot-update-e2e / store-e2e / silent-e2e / usability-e2e / alarm-e2e / auth-e2e / lock-e2e / conflict-e2e / users-e2e
npm run test:store       # SQLite 驱动 + 多站点 + 审计 + 凭据清理 + 凭据静态加密 + 重启持久化（20 项，约 1s）
npm run test:silent      # 真实 MQTT 单点位静默区分（约 10s）
npm run stress           # 50 图 × 200 点位压测（file 驱动，约 20s）
STORE_DRIVER=sqlite npm run stress   # 同一压测在 SQLite 驱动下运行，写入 stress-sqlite-report.json
npm run test:pg          # PostgreSQL 驱动存储/审计/凭据/重启（20 项，含凭据加密）；推荐指向 Docker 实例，未设 DATABASE_URL 时回退本机临时 PostgreSQL
npm run stress:pg        # PostgreSQL 驱动的 50 图 × 200 点位压测，写入 stress-postgres-report.json
# 本地 Docker PostgreSQL（postgres:16-alpine，仅绑定 127.0.0.1:5600）
(cd ../diagram-flow-server && docker compose up -d)
DATABASE_URL=postgres://postgres:postgres@127.0.0.1:5600/diagram_flow npm run test:pg
DATABASE_URL=postgres://postgres:postgres@127.0.0.1:5600/diagram_flow npm run stress:pg
DATABASE_URL=postgres://user:pass@host:5432/db npm run test:pg   # 连接已有 PostgreSQL（每次用独立 schema，结束后清理）
npm run test:all         # 功能套件 + 压测
node run-all.mjs hot-update-e2e stress   # 只跑指定套件，可任意组合；`all` 等价于全部
```

> Windows 下若 `pnpm` 启动器异常，可先 `cd diagram-flow && node node_modules/vite/bin/vite.js build`，再 `cd e2e && node run-all.mjs`。

所有套件均**自包含**：各自启动隔离端口的 Broker / 后端 / 静态服务 / 无头 Chrome，结束时清理子进程与临时目录，可串行重复执行。结果（JSON 报告、截图）输出到 `e2e/results/`（已 gitignore）。

| 套件 | 脚本 | 占用端口 | 覆盖内容 |
|---|---|---|---|
| MQTT 全链路 | `e2e.mjs` | TCP 1883 / WS 9001 / HTTP 9101 / 静态 5190 / CDP 9223 | 面板新增数据源与点位 → 图元绑定与多规则触发器 → 运行态 MQTT over WS → 5 组换热站工况断言 `text` / `background` 与延迟 |
| 交付链路 | `delivery-e2e.mjs` | TCP 1884 / WS 9002 / HTTP 9102 / 后端 3110 / 静态 5192 / CDP 9224 | 带认证 Broker；导出 JSON 脱敏 → 服务端图纸无明文 → 凭据独立库 → 发布版本 → 运行页注入凭据建连 → 真实推数；后端设置 `CREDENTIAL_KEY`，断言 health 为 encrypted、凭据文件为 `enc:v1:` 密文且不含明文（9 项） |
| 链路韧性 | `link-e2e.mjs` | TCP 1885 / WS 9003 / HTTP 9103 / 后端 3110 / 静态 5191 / CDP 9225 | 数据源超时配置与「待生效」提示 → 在线 → 停 Broker 超时置灰 → 重启 Broker 自动重连恢复 → 配置提示清除 |
| 发布热更新 | `hot-update-e2e.mjs` | TCP 1886 / WS 9004 / HTTP 9104 / 后端 3112 / 静态 5193 / CDP 9226 | 带认证 Broker；未发布不切换 → 发布 v2 自动热切换（不整页刷新、保留视图、新凭据注入、旧连接断开/新连接建立）→ 真实推数 → 后端中断保留旧版并退避恢复 → 连续发布 v3 → 回滚发布 v2 |
| 存储与审计 | `store-e2e.mjs` | 后端 3114 | SQLite 驱动（`STORE_DRIVER=sqlite`）+ `CREDENTIAL_KEY`；多站点归属/过滤/跨站 404/非法 site 400；凭据密文落盘（绕过后端直读原始存储无明文）与重启后解密；发布版引用保留凭据、发布新版清理孤儿凭据；审计覆盖创建/凭据/更新/发布/删除且无明文；进程重启后图纸/版本/凭据/审计持久化；删图清理全部凭据（20 项） |
| PostgreSQL 存储 | `pg-e2e.mjs` | 后端 3114 + 外部 PostgreSQL（默认 Docker `127.0.0.1:5600`，或 `DATABASE_URL`；无连接串时回退临时实例随机端口） | 与「存储与审计」同一套 20 项断言，`STORE_DRIVER=postgres`；设置 `DATABASE_URL` 时连接外部库（如 `docker compose up -d` 启动的 `postgres:16-alpine`），每次使用独立 `PGSCHEMA`，结束 `DROP SCHEMA ... CASCADE`；未设置时由 `lib/pg-temp.mjs` 用本机 PostgreSQL 程序 `initdb` 启动临时实例（trust 认证、独立目录，结束停止并删除） |
| 单点位静默 | `silent-e2e.mjs` | TCP 1888 / WS 9006 / HTTP 9106 / 后端 3115 / 静态 5195 / CDP 9228 | 带认证 Broker；同源两点位只推主点位 → 超过 `staleTimeoutMs` 后数据源仍在线、仅静默点位图元覆盖「点位静默」、HUD 显示 1 点位静默 → 恢复推送消失 → 全部停推转数据源级「数据超时」→ 恢复在线 |
| 规模压测 | `stress.mjs` | TCP 1887 / WS 9005 / HTTP 9105 / 后端 3113 / 静态 5194 / CDP 9227 | 50 图 × 200 点位：种子批量写入、列表/当前版/发布版读取、更新与同图并发乐观锁、发布、50 路元数据轮询（模拟 50 个运行页）；浏览器单图 200 点位加载、20Hz × 1s 突发推数与单帧端到端延迟 |
| 部署演练（P0-1） | `deploy-rehearsal.mjs` | HTTPS 8443 / 后端 3115 / TCP 18835 / WS 19005 / 状态 19105 / CDP 9229 / Nginx 容器 | 自签 CA + `nginx:1.27-alpine` + `/hmi/` 子路径构建；校验 CA 链、SPA 刷新、API/WSS 反代、根路径隔离、带认证 WSS 推数与混合内容（12 项，结果写 `outputs/deploy-rehearsal-report.json`） |
| 备份恢复演练（P0-2） | `backup-restore-e2e.mjs` | 后端 3121/3122/3123 / TCP 18841 / Docker PG 5600 | 三驱动写入 2 站点 2 图纸 3 版本 + 2 条密文凭据 + 7 条审计 → 备份（`$DATA_DIR` 冷备 / `pg_dump -n <schema>`）→ 清空/DROP SCHEMA → 恢复 → 快照与密文字节一致、凭据解密联调、错误密钥拒绝（28 项，结果写 `outputs/backup-restore-e2e-report.json`） |
| 用户认证（0.7.0 A18） | `auth-e2e.mjs` | 后端 3209 / 静态 5199 / CDP 9232 | `YWCS_AUTH=on` + `YWCS_ADMIN_PASSWORD` 引导；未登录写 401/读 200 → admin 登录建图发布 → 建 operator/engineer → 角色矩阵（operator 写 403、engineer 写 201、用户管理仅 admin）→ UI 401 自动弹登录框 → op1 登录、浏览器会话令牌落库且 operator 级写（搁置）通过 → 确认审计 actor=会话身份（body.by 覆盖无效）→ 注销后会话失效（10 项，结果写 `outputs/auth-e2e-report.json`） |
| 编辑锁与协同（0.7.0 A19） | `lock-e2e.mjs` | 后端 3210 / 静态 5200 / CDP 9233 | `YWCS_AUTH=on`；operator 加锁 403 → eng1 加锁 201 → eng2 冲突 409 且回传 holder → eng2 编辑器显示软只读横幅（无接管按钮）→ 点击保存被拦截且版本不变 → admin 登录后横幅出现接管按钮并点击 → 锁持有者=admin、审计 `drawing.lock.takeover` from=eng1 → 接管后可保存（版本 +1）→ 被接管方再获取 409 → 释放后锁为空（7 项，结果写 `outputs/lock-e2e-report.json`） |
| 保存冲突增强（0.7.0 A20） | `conflict-e2e.mjs` | 后端 3211 / 静态 5201 / CDP 9234 | file 驱动 + `YWCS_AUTH=on`；v1 创建 / v2 保存 → API 以 baseVersion=1 保存得 409（serverVersion=2，diff：图元 新增2/删除1，连线 新增1）→ eng1 打开编辑器加载 v2（`getData()` 图元不重复，防回归）→ 他端保存 v3 → 浏览器点保存弹冲突弹窗（serverVersion=v3，摘要为服务端 v3 相对基线 v2：图元 新增1/修改1/删除0，连线 新增1/修改0/删除0）→ 选「以我的版本覆盖」版本 v3→v4 且审计 `drawing.save.overwrite`（actor=eng1，overwrittenVersion=3）→ 再冲突选「拉取最新」版本保持 v5、路由同步 version=5、无新覆盖审计（8 项，结果写 `outputs/conflict-e2e-report.json`） |
| 用户管理与改密 UI（0.7.0 A21） | `users-e2e.mjs` | 后端 3212 / 静态 5202 / CDP 9235 | file 驱动 + `YWCS_AUTH=on`；admin 顶栏账户入口打开账户弹窗（显示当前用户，含用户管理区）→ UI 新建 ui-op（默认 operator）→ UI 改角色为 engineer（t-select）→ UI 重置密码（新密码登录 200、旧密码 401）→ operator 视角有自助改密、无用户管理区 → UI 删除 ui-op（行消失、登录 401）→ 删除最后一个 admin 被 409 拦截并提示 last admin → 自助改密（新密码 200、旧密码 401）（8 项，结果写 `outputs/users-e2e-report.json`） |

> 端口固定用于复现报告中的数值；同一时间只应运行一个套件（`run-all.mjs` 已顺序执行）。`e2e.mjs` 默认占用 TCP 1883 / WS 9001 / 状态 9101，若被本机其他 Broker（如 EMQX 容器）占用，可用 `E2E_TCP_PORT` / `E2E_WS_PORT` / `E2E_STATUS_PORT` 覆盖后单独运行。

## 压测门槛（SLO）

`stress.mjs` 的阈值写在脚本顶部 `SLO` 中（较宽松，便于在 CI 共享机型上复现；本机实测数值见 `outputs/热更新与压测报告.md` 与 `outputs/P2-多站点与静默点位报告.md`）：

- 后端：列表 p95 ≤ 1500 ms、当前版/发布版读取 p95 ≤ 800 ms、更新与发布 p95 ≤ 800 ms、发布元数据轮询 p95 ≤ 500 ms；全部请求 0 错误；
- 同图并发乐观锁：每图 6 并发（同一 `baseVersion`）恰好 1 成功 + 5 冲突（409），最终版本只 +1；
- 浏览器：单图 200 点位加载 ≤ 20 s、200 点位 20 Hz 突发 20 帧后 200/200 收敛且更新项计数 4000、单帧端到端 p95 ≤ 1500 ms。

可用环境变量缩小规模做冒烟：`STRESS_DRAWINGS=10 STRESS_POINTS=50 node stress.mjs`。设置 `STORE_DRIVER=sqlite` 后后端以 SQLite 驱动启动并另写 `results/stress-sqlite-report.json`（不覆盖 file 基线）。PostgreSQL 建议通过 `node pg-stress.mjs`（`npm run stress:pg`）运行：优先用 `DATABASE_URL` 指向 `../diagram-flow-server/docker-compose.yml` 启动的实例（`postgres://postgres:postgres@127.0.0.1:5600/diagram_flow`），未设置时回退临时实例；结果写入 `results/stress-postgres-report.json`。

> 推荐使用 Docker 实例：`cd ../diagram-flow-server && docker compose up -d`（`postgres:16-alpine`，仅绑定 `127.0.0.1:5600`，可用 `PG_HOST_PORT` 覆盖宿主机端口），随后设置 `DATABASE_URL=postgres://postgres:postgres@127.0.0.1:5600/diagram_flow` 运行 `test:pg` / `stress:pg`。未设置 `DATABASE_URL` 时回退为本机临时实例：优先使用 `PG_BIN` 指向的 bin 目录，否则探测常见安装路径（Windows `C:/Program Files/PostgreSQL/*/bin`、macOS Homebrew/Postgres.app、Linux `/usr/lib/postgresql/*/bin`）与 `PATH`；都没有时请改用 Docker 或外部连接串。两条路径都不影响本机已有 PostgreSQL 服务。

## 部署演练（P0-1）

本机复现 HTTPS/WSS + 子路径 `/hmi/` + Nginx 反代（自签证书，需 Docker）：

```bash
# Git Bash / MSYS 环境需 MSYS_NO_PATHCONV=1，避免 /hmi/ 被转换成 Windows 路径
cd df-src
MSYS_NO_PATHCONV=1 VITE_BASE_PATH=/hmi/ pnpm --filter diagram-flow build
pnpm --filter diagram-flow-e2e deploy:rehearsal
```

脚本自行生成自签 CA 与服务器证书、启动隔离 Broker/后端/Nginx/Chrome，执行 12 项断言并输出 `outputs/deploy-rehearsal-report.json` 与 `outputs/deploy-rehearsal-screenshot.png`。演练结束后须重新以默认 `VITE_BASE_PATH` 构建 `dist`，再运行常规 E2E。详见 `outputs/部署演练报告.md`。

## 备份恢复演练（P0-2）

```bash
pnpm --filter diagram-flow-e2e test:backup
```

脚本自动检测并启动 Docker PostgreSQL（若未运行），对 file/sqlite/postgres 依次执行备份→清空→恢复→全量快照与凭据解密校验，结束后清理演练 schema。详见 `outputs/备份恢复演练报告.md`。

## 文件

- `lib/harness.mjs`：Chrome 探测（`CHROME_PATH` → 各平台默认路径 → PATH）、无头启动、CDP 客户端、等待与报告工具
- `broker.mjs`：Aedes Broker（TCP + WebSocket `/mqtt` + `/status`，可选 `AUTH_USER`/`AUTH_PASS`）
- `publisher.mjs`：换热站遥测模拟器（`--seq=normal,warn,alarm,alarmP --interval=1600`）
- `static-server.mjs`：静态服务 `diagram-flow/dist`，并把 `/api/*` 代理到图纸后端
- `run-all.mjs`：顺序运行套件并汇总（默认不含 `stress`，用 `all` 或显式指定）
- `lib/pg-temp.mjs`：临时 PostgreSQL 实例（initdb + 随机端口 postgres 子进程，未设 `DATABASE_URL` 时的回退方案，退出清理；Docker 方式见 `../diagram-flow-server/docker-compose.yml`）
- `e2e.mjs` / `delivery-e2e.mjs` / `link-e2e.mjs` / `hot-update-e2e.mjs` / `store-e2e.mjs` / `silent-e2e.mjs` / `usability-e2e.mjs` / `stress.mjs`
- `alarm-e2e.mjs`：报警引擎 / 历史趋势 / 工业图库端到端（真实 MQTT 超限→报警→UI 确认→后端事件落库→恢复→历史归档→趋势折线渲染→图库面板与拖入→0.5.0 状态符号三态换图 A15；结果写 `outputs/alarm-e2e-report.json`、`outputs/alarm-e2e-screenshot.png`，命令 `pnpm --filter diagram-flow-e2e test:alarm`）
- `usability-e2e.mjs`：内置换热站示例一键载入、图元数据面板解析、快捷键弹窗、空态入口、真实 MQTT 推数联动、数据源测试连接（成功/失败/临时客户端释放）与点位表 CSV 导入（追加去重/类型回退/覆盖）（14 项，纳入默认 `run-all.mjs`；结果写 `outputs/usability-e2e-report.json`、`outputs/usability-e2e-screenshot.png`，命令 `pnpm --filter diagram-flow-e2e test:usability`）
- `pg-e2e.mjs` / `pg-stress.mjs`：PostgreSQL 驱动调度（`DATABASE_URL` 外部库或临时实例，执行后清理 schema/实例）
- `deploy-rehearsal.mjs` / `deploy-rehearsal.conf`：HTTPS/WSS + 子路径 `/hmi/` 部署演练与 Nginx 模板（不纳入默认 `run-all.mjs`，需先以 `VITE_BASE_PATH=/hmi/` 构建 `dist`）
- `backup-restore-e2e.mjs`：三驱动备份恢复演练（不纳入默认 `run-all.mjs`；PostgreSQL 用独立 `PGSCHEMA`，结束清理）
- `acceptance-precheck.mjs` / `c3-brand-check.mjs`：验收清单 C/D 本机预检（12 项实测 + 9 项证据复核）与 `VITE_BRAND_NAME` 品牌覆盖专项实测；结果写 `outputs/acceptance-precheck-report.json`、`outputs/c3-brand-check-report.json`，详见 `outputs/验收预检报告.md` 与 `outputs/客户验收签认清单.md`

## CI

`.github/workflows/ci.yml` 在每次提交时执行后端单测（file / sqlite / postgres）、类型检查、ESLint、构建、全部功能端到端套件、PostgreSQL 存储 E2E 与 50×200 压测（file + sqlite + postgres），并上传 `e2e/results` 为制品。CI 通过 `postgres:16` service 容器提供数据库，连接串经 `DATABASE_URL` / `TEST_DATABASE_URL` 注入。
