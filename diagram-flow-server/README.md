# diagram-flow-store · 图纸与凭据后端

Node.js 服务，解决交付中的**图纸版本/发布持久化**、**连接凭据隔离与静态加密**、**多站点归属**与**审计日志**。默认监听 `127.0.0.1:3100`。`file` / `sqlite` 驱动零第三方依赖；`postgres` 驱动依赖 `pg`（已随本包安装）。

## 启动

```bash
# 默认：文件驱动（零依赖）
node server.mjs
# 单实例生产：SQLite 驱动（Node >= 22.13，内置 node:sqlite，零第三方依赖）
STORE_DRIVER=sqlite node server.mjs
# 多实例 / 集中式数据库：PostgreSQL 驱动（依赖 pg）
STORE_DRIVER=postgres DATABASE_URL=postgres://hmi:pass@db.internal:5432/diagram_flow node server.mjs

# 仓库根目录
pnpm --filter diagram-flow-store start
# 完整配置示例
STORE_DRIVER=sqlite HOST=127.0.0.1 PORT=3100 API_TOKEN=your-token DATA_DIR=/var/lib/diagram-flow/data node server.mjs
```

**本地 Docker PostgreSQL（开发/验证，不用于生产）**

仓库自带 `docker-compose.yml`（`postgres:16-alpine`，仅绑定 `127.0.0.1:5600`，数据卷 `diagram_flow_pgdata`）：

```bash
cd diagram-flow-server
docker compose up -d                      # 宿主机端口冲突时：PG_HOST_PORT=5601 docker compose up -d
STORE_DRIVER=postgres \
  DATABASE_URL=postgres://postgres:postgres@127.0.0.1:5600/diagram_flow \
  node server.mjs
docker compose down                       # 停止并删除容器（数据卷保留）；加 -v 同时删除数据卷
```

默认宿主端口取 5600 是因为系统 5432 常被本机 PostgreSQL 服务占用；容器内置 `pg_isready` 健康检查，`docker compose up -d` 后等待数秒即可连。正式环境请替换为受管数据库并启用 TLS/强密码/最小权限账号。

| 变量 | 默认 | 说明 |
|---|---|---|
| `HOST` | `127.0.0.1` | 仅监听本机，由反代/网关对外 |
| `PORT` | `3100` | 服务端口 |
| `API_TOKEN` | 空（不鉴权） | 设置后所有 `/api/*`（除 `/api/health`、`/api/version`）需带 `X-API-Token` |
| `DATA_DIR` | `./data` | `file` / `sqlite` 驱动的数据目录（图纸、凭据、审计） |
| `CREDENTIAL_KEY` | 空（明文，启动告警） | 凭据静态加密密钥：32 字节（64 位十六进制或 base64，生成 `node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"`）。设置后凭据以 AES-256-GCM 密文（`enc:v1:` 前缀）落盘，三个驱动统一生效；旧明文在首次启动时原地迁移；密钥错误/缺失时读取密文返回 500；丢失密钥需重新录入凭据 |
| `STORE_DRIVER` | `file` | `file` / `sqlite` / `postgres`（`postgresql` 等价） |
| `DATABASE_URL` | 空 | PostgreSQL 连接串（仅 `postgres` 驱动），例如 `postgres://user:pass@host:5432/diagram_flow?sslmode=require`；未设置时回退 `PGHOST` / `PGPORT` / `PGUSER` / `PGPASSWORD` / `PGDATABASE` |
| `PGSCHEMA` | 空 | 可选，PostgreSQL 独立 schema（小写标识符 `[a-z_][a-z0-9_]{0,62}`）；启动时自动 `CREATE SCHEMA IF NOT EXISTS`，表全部建在该 schema 下，可实现环境/实例隔离 |
| `PGPOOL_MAX` | `10` | PostgreSQL 连接池上限 |
| `PG_CONNECT_TIMEOUT_MS` | `10000` | PostgreSQL 连接超时（毫秒） |
| `CORS_ORIGIN` | 本地 5190/5173 | 允许跨域的来源，逗号分隔 |

前端同源走 `/api`：开发环境由 `diagram-flow/vite.config.ts` 代理到 `3100`；生产由 Nginx 反代。启用 `API_TOKEN` 时，前端在 `localStorage.setItem('df_api_token', token)` 配置令牌，请求自动带 `X-API-Token`。

## 存储驱动

三种驱动对外接口一致、行为一致，均支持图纸 `site` 归属、审计日志、凭据清理与发布元数据：

| | `file`（默认） | `sqlite`（单实例生产） | `postgres`（多实例生产） |
|---|---|---|---|
| 依赖 | 无 | Node >= 22.13 内置 `node:sqlite` | `pg` |
| 存储 | `$DATA_DIR/{drawings,credentials}/<id>.json`、`audit.jsonl` | `$DATA_DIR/diagram-flow.db` | 连接串指定数据库（可配 `PGSCHEMA`） |
| 表 / 结构 | JSON 文件 | `drawings` / `drawing_versions` / `credentials` / `audit_log` | 同 sqlite，`data`/`detail` 为 `JSONB`，`audit_log.id` 为 `BIGSERIAL` |
| 并发写 | 进程内按图纸 id 互斥队列 + 原子写 | `BEGIN IMMEDIATE` 事务（单进程串行） | 事务内 `SELECT ... FOR UPDATE` 行锁（**跨进程/跨实例串行**） |
| 适用 | 单站点、小规模、无 Node 22.13 的环境 | 单实例、多站点、审计落库 | 多实例部署、高可用、集中式数据库与备份体系 |
| 50 路 meta 轮询实测 p95 | ≈ 109 ms | ≈ 32 ms | ≈ 38 ms（约 2,900 req/s） |
| 50 图列表实测 p95 | ≈ 409 ms | ≈ 6 ms | ≈ 9 ms |

**PostgreSQL 说明**

- 首次启动（`init()`）在 advisory lock 保护下建表/建索引（`CREATE ... IF NOT EXISTS`），多实例同时启动不会冲突；schema 由 `PGSCHEMA` 指定时自动创建。
- `update` / `release` / `remove` 在事务内锁定图纸行再读写，同图并发 `PUT` 跨实例同样「1 成功 + 其余 409」，不会丢版本；乐观锁语义与另外两种驱动一致。
- 备份与高可用使用标准 PostgreSQL 方案（`pg_dump`/物理备份/流复制）；未设置 `CREDENTIAL_KEY` 时凭据以明文 `JSONB` 存储，请限制数据库账号权限并加密备份；启用后为 AES-256-GCM 密文。
- 本驱动不读取 `DATA_DIR`；`/api/health` 返回 `driver: "postgres"`。

## 接口

所有写操作在成功后写入审计日志；`X-Actor` 请求头可标记操作者（限 64 字符）。

| 方法与路径 | 说明 |
|---|---|
| `GET /api/health` | 健康检查（无需令牌），返回 `{ ok, service, version, auth, driver, credentials }`；`version` 取自单一版本源 `../VERSION`，`credentials` 为 `encrypted` 或 `plaintext` |
| `GET /api/version` | 版本信息（无需令牌），返回 `{ name, version, service }`，供部署核对前后端版本 |
| `GET /api/sites` | 站点汇总：`[{ id, name, drawings, updatedAt }]` |
| `GET /api/drawings` | 图纸列表（含 `site` / `currentVersion` / `releaseVersion`）；`?site=` 或 `X-Site` 过滤站点 |
| `POST /api/drawings` | 新建 v1，body `{name, data, note, site?}`；落库前强制脱敏 |
| `GET /api/drawings/:id` | 读取图纸；`?version=N` 或 `?release=1`；返回强制脱敏，含 `site`、`releasedAt` |
| `GET /api/drawings/:id/meta` | 轻量发布元数据（`currentVersion`/`releaseVersion`/`releasedAt`/`updatedAt`，不含图元数据），供运行页轮询热更新 |
| `PUT /api/drawings/:id` | 保存新版本，body `{data, baseVersion, note}`；版本冲突返回 409；返回 `prunedCredentials` |
| `GET /api/drawings/:id/versions` | 版本历史 |
| `POST /api/drawings/:id/release` | 发布指定版本，body `{version}`（省略则当前版本）；返回 `releaseVersion`、`releasedAt`、`prunedCredentials` |
| `DELETE /api/drawings/:id` | 删除图纸并清理其全部凭据，返回 `removedCredentials` |
| `GET /api/credentials/:drawingId` | 该图纸已存凭据的数据源 id 列表（不返回值） |
| `GET/PUT/DELETE /api/credentials/:drawingId/:dsId` | 独立凭据库读 / 写 / 删 |
| `GET /api/audit` | 审计查询：`?site=&drawingId=&action=&limit=`（默认 100，最大 500），倒序返回 `{ items, total }` |

**站点边界**：单图接口（`GET/PUT/DELETE /api/drawings/:id`、`/:id/meta`、`/:id/versions`、`/:id/release`）如带 `?site=` 或 `X-Site`，与图纸归属不一致时返回 404；不带时按全局图纸 id 处理。站点 ID 规则 `[A-Za-z0-9_-]{1,64}`，非法返回 400。当前为单令牌鉴权，`site` 是数据分区而非租户隔离；按站点独立授权请在网关层或独立实例/独立令牌实现。

## 审计日志

- 动作：`drawing.create`、`drawing.update`、`drawing.release`、`drawing.delete`、`credentials.save`、`credentials.delete`。
- 字段：`ts`、`site`、`drawingId`、`action`、`actor`、`detail`、`ip`。`actor` 优先取 `X-Actor`；未带且启用令牌时为 `token:<sha256前8位>`；否则 `anonymous`。
- `detail` 仅记录元数据（版本号、脱敏字段数、被清理的 dsId、凭据 key 名称等），**不记录凭据值**。
- 审计写入失败不阻断业务（服务端输出 `[AUDIT-ERROR]` 日志），生产需对日志告警。
- `file` 驱动追加写 `$DATA_DIR/audit.jsonl`；`sqlite` 写入 `audit_log` 表；`postgres` 写入 `audit_log` 表（`JSONB` detail、`BIGSERIAL` id）。

## 凭据隔离与清理规则

1. 前端 `src/services/sanitize.ts` 与服务端 `lib/sanitize.mjs` 使用同一套敏感键表：`password`、`username`、`token`、`secret`、`apiKey`、`authorization` 等（大小写不敏感）。
2. 「下载文件」「保存」「保存到服务端」均先脱敏；服务端落库与读取时再次强制脱敏，任何接口响应与导出文件都不含明文凭据。
3. 凭据由 `extractCredentials()` 提取后单独写入 `/api/credentials/:drawingId/:dsId`；运行页 `/view?drawingId=...&release=1` 通过 `loadDrawingWithCredentials()` 注入内存供 MQTT Worker 建连，不落盘、不导出。
   - **静态加密**：配置 `CREDENTIAL_KEY` 后，凭据在落盘前用 AES-256-GCM 加密（随机 12 字节 IV、`enc:v1:<iv>:<tag>:<ciphertext>`，AAD 固定 `diagram-flow:credentials:v1`）。文件驱动写入密文文本；SQLite 的 `credentials.data` 列为密文；PostgreSQL 的 `credentials.data` 为 JSONB 字符串。API 读取时在内存解密，响应仍为明文供运行页注入。
   - **迁移与兼容**：首次以密钥启动时自动把旧的明文凭据原地加密（幂等；文件驱动在 `init()`、SQLite 在构造、PostgreSQL 在 `init()` 的 advisory lock 内），启动日志输出迁移数量。未配置密钥时保持明文格式，启动日志告警；未配置密钥却读到密文、或密钥不匹配时，接口返回 500 并提示 `CREDENTIAL_KEY`，不泄露明文。
4. **自动清理**：保存新版本或发布版本时，服务端删除「既不被当前编辑版引用、也不被当前发布版引用」的数据源凭据，并在响应 `prunedCredentials` 返回被清理的 dsId。删除数据源但尚未发布新版本时旧发布版仍可用，凭据保留至新版本发布；回滚发布到旧版本时其数据源凭据仍保留。
5. 删除图纸（`DELETE /api/drawings/:id`）清理该图纸全部凭据，返回 `removedCredentials` 数量。
6. 直接通过凭据接口写入、但图纸中并不存在的“孤立凭据”，会在下次保存/发布或删图时被清理；单条立即删除仍用 `DELETE /api/credentials/:drawingId/:dsId`。

## 部署安全边界

- 仅绑定 `127.0.0.1` 并由 Nginx/网关反代；对外必须启用 HTTPS/WSS 与鉴权令牌，避免凭据库与审计接口被直接读取。
- 凭据接口返回明文供运行页内存注入，因此不得无鉴权暴露到公网；生产建议改为后端代理 MQTT 连接、由网关签发短期令牌。
- 生产环境必须设置 `CREDENTIAL_KEY`（与数据库/数据目录分离保管，勿写入仓库或备份明文）；单密钥模式暂不支持自动轮换，轮换需用旧密钥读取后以新密钥重写（或重新录入凭据）。`/api/health` 的 `credentials` 字段可用于运维核查是否启用。
- 单实例可用 `file` / `sqlite`；多实例部署请使用 `postgres`（同图并发写入由数据库行锁串行化），并保留单一数据库实例的高可用方案。
- 发布热更新：运行页轮询 `/api/drawings/:id/meta`，发现 `releaseVersion + releasedAt` 变化后拉取发布版并热切换；每个运行页默认每 5 s 一次请求。50 路并发 500 次实测 p95：file ≈ 109 ms、sqlite ≈ 32 ms、postgres ≈ 38–61 ms。
- 请求体上限 10 MB；id/site 仅允许 `[A-Za-z0-9_-]{1,64}`，防止路径穿越。
- 进程收到 `SIGINT` / `SIGTERM` 时关闭 HTTP 服务并释放存储连接（PostgreSQL 连接池 / SQLite 句柄）。

## 验证

```bash
npm test        # node --test，26 项：file 10 项 + sqlite 5 项 + crypto 5 项 + postgres 6 项
# postgres 测试需要 TEST_DATABASE_URL 或 DATABASE_URL，未设置时自动跳过 6 项（不阻断 file/sqlite/crypto 测试）
docker compose up -d    # 本地 Docker PostgreSQL 16（127.0.0.1:5600）
TEST_DATABASE_URL=postgres://postgres:postgres@127.0.0.1:5600/diagram_flow npm test
npm run test:pg # 只跑 PostgreSQL 用例（每次使用随机 schema，结束后 DROP SCHEMA ... CASCADE）
# 覆盖：脱敏、凭据隔离、凭据静态加密（AES-256-GCM / 篡改拒绝 / 三驱动密文落盘 / 旧明文自动迁移 / 缺失密钥 500）、版本/乐观锁/发布、发布元数据、同图并发串行、多站点、审计、凭据清理、持久化、鉴权与路径防护
```

端到端验证见 `../e2e/`：

- `delivery-e2e.mjs`：带认证 Broker 交付链路（导出脱敏 → 服务端 → 凭据隔离 → 发布 → 运行页注入）；
- `hot-update-e2e.mjs`：发布热更新与回滚；
- `store-e2e.mjs`：SQLite 驱动 + 多站点 + 审计 + 凭据清理 + 凭据静态加密 + 重启持久化（20 项）；
- `pg-e2e.mjs`：PostgreSQL 驱动执行同一套 20 项检查（推荐 `DATABASE_URL=postgres://postgres:postgres@127.0.0.1:5600/diagram_flow` 指向 `docker compose up -d` 启动的实例；未设 `DATABASE_URL` 时回退本机临时 PostgreSQL 实例，结束后停止并删除）；
- `pg-stress.mjs`：PostgreSQL 驱动下的 50 图 × 200 点位压测（15 项）；
- `silent-e2e.mjs`：单点位静默区分（6 项）；
- `stress.mjs`：50 图 × 200 点位压测（支持 `STORE_DRIVER=sqlite` / `postgres`）。

完整运行方式与实施文档见 `../docs/diagram-flow/操作手册.md`。
