# Changelog

所有重要变更记录在此。版本号遵循 [SemVer 2.0.0](https://semver.org/lang/zh-CN/)，单一版本源为 `VERSION`，由 `scripts/version.mjs` 同步至 `diagram-flow`、`diagram-flow-server`、`e2e` 三个包；发布标签格式为 `ywcs-v<version>`。

## [Unreleased]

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
