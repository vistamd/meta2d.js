# diagram-flow 组态设计器

面向工业现场的 2D 组态与数据绑定设计器：绘制工艺流程画面，配置数据源（MQTT / WebSocket / HTTP / SSE / SQL）与点位，把数据点绑定到图元属性，配置条件告警触发器，发布后在运行态监视实时数据与链路状态。

基于 [Meta2d.js](https://github.com/le5le-com/meta2d.js)（MIT）二次开发，界面品牌可配置。

## 快速开始

```bash
# 仓库根目录（df-src）安装全部 workspace 依赖
pnpm install

# 开发（默认 80 端口；/api 代理到 127.0.0.1:3100 的图纸后端）
pnpm --filter diagram-flow start

# 类型检查 / 代码检查 / 生产构建
pnpm --filter diagram-flow typecheck
pnpm --filter diagram-flow lint
pnpm --filter diagram-flow build
# 或一次跑完：pnpm --filter diagram-flow verify
```

## 配套服务

| 目录 | 说明 | 命令 |
|---|---|---|
| `../diagram-flow-server` | 图纸版本、发布、凭据隔离、多站点与审计后端（file / sqlite 零第三方依赖，postgres 依赖 pg；默认 3100） | `pnpm --filter diagram-flow-store start` |
| `../e2e` | 真实 MQTT / 交付链路 / 断线重连 / 发布热更新 / 存储审计（SQLite、PostgreSQL）/ 单点静默端到端回归与 50×200 压测 | `pnpm --filter diagram-flow-e2e test`、`pnpm --filter diagram-flow-e2e stress`、`test:pg`、`stress:pg` |

运行方式、接口与部署说明见 `../diagram-flow-server/README.md` 与 `../e2e/README.md`；实施与验收流程见 `../docs/diagram-flow/操作手册.md`。

## 配置（构建时环境变量）

复制 `.env.example` 为 `.env.local` 后按需覆盖：

| 变量 | 默认值 | 作用 |
|---|---|---|
| `VITE_BRAND_NAME` | `YWCS 组态设计器` | 页面标题与关于对话框中的产品名 |
| `VITE_BRAND_SHORT` | `YWCS` | 简称 |
| `VITE_BRAND_COMPANY` | 空 | 署名/技术支持单位 |
| `VITE_BRAND_URL` | 空 | 官网外链（为空不渲染） |
| `VITE_BASE_PATH` | `/` | 子路径部署前缀，如 `/hmi/`，路由与静态资源同步生效 |
| `VITE_DRAWING_API` | `http://127.0.0.1:3100` | 开发态 `/api` 代理目标 |
| `VITE_RELEASE_POLL_MS` | `5000` | 运行页发布热更新轮询间隔（ms，500~60000；URL `?poll=` 可临时覆盖） |

品牌默认值集中定义在 `src/brand.ts`，界面 Logo 为 `src/components/BrandLogo.vue` 与 `public/brand-logo.svg`。

## 目录结构（本项目新增/改造部分）

```
src/
  brand.ts                     品牌配置（环境变量覆盖）
  components/BrandLogo.vue     矢量 Logo
  services/
    sanitize.ts                图纸脱敏 / 凭据提取与注入（与后端同构）
    linkMonitor.ts             链路监控：数据源 等待/在线/超时/停用 + 点位级静默判定（staleTimeoutMs）
    releaseWatcher.ts          发布热更新监视：轮询发布元数据、退避重试、页面隐藏暂停
    hotSwap.ts                 运行态热切换：整体替换图纸、保留视图、不整页刷新
    storage/remote.ts          图纸后端接口封装 + 发布版加载与凭据注入
  views/editor/
    Header.vue                 文件/编辑/工具/帮助菜单，服务端保存与发布、关于对话框
    FileProps.vue              图纸属性：画布 / 样式 / 数据
    PenProps.vue               图元属性：外观 / 动画 / 交互 / 数据
    components/DatasourcePanel.vue  图纸级数据源与点位配置、超时阈值、待生效提示
    components/DataPanel.vue   图元级属性绑定与多条件触发器编辑
    services/datasources.ts    数据源共享状态与待生效标记
  views/view/
    Index.vue                  运行页：加载本地或服务端发布版，发布版自动热更新
    components/LinkHud.vue     链路状态条 + 数据超时 / 点位静默两级覆盖层
    components/ReleaseBadge.vue 发布版本与热更新状态徽标
```

## 质量与合规

- `pnpm --filter diagram-flow typecheck`：`vue-tsc --noEmit`
- `pnpm --filter diagram-flow lint`：ESLint 9 flat config（`eslint.config.js`）
- `pnpm --filter diagram-flow build`：Vite 生产构建
- 端到端：`../e2e`（真实 MQTT Broker + 浏览器 Worker + 无头 Chrome，CI 已接入；含 store-e2e、pg-e2e 与 silent-e2e）
- 后端单测：`pnpm --filter diagram-flow-store test`（file + sqlite + 凭据加密 20 项；设置 `TEST_DATABASE_URL` 后含 PostgreSQL 共 26 项）
- 第三方许可清单：`THIRD-PARTY-NOTICES.md`（`pnpm --filter diagram-flow notices` 重新生成）
- 上游归属：`NOTICE`，根目录 `../LICENSE`（MIT，Copyright (c) le5le. http://le5le.com）
