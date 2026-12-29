# 开发日志索引

按天记录。新的一天新建 `YYYY-MM-DD.md`，一天内多条变更按时间顺序用 `##` 段落记录，跨天工作按天分开记录，不在同一天续写昨天。

## 时间线（新 → 旧）

| 日期 | 主题 |
|---|---|
| [2026-12-30](2026-12-30.md) | 修复 #25：登录重定向 / HTML 登录页 / `retcode=6102` 归类为 `AUTH_SESSION_EXPIRED`（PR #27）；修复 #24：`userArchive` 正常推进时保存切片 checkpoint（PR #26） |
| [2026-12-27](2026-12-27.md) | 本机浏览器调试选型调研（opencli 2.2.0 已接入已登录会话；agent-browser / 原生 CDP 现状与启用方式）补充到 `opencli-browser-bridge.md` §10；新增 `weibo-browser-debug` 技能（skill-creator 规范，含 `check.ts` 自检） |
| [2026-11-24](2026-11-24.md) | Agent Skill 按规范重构：SKILL.md 瘦身到 280 行 + `references/troubleshooting.md`；`scripts/weibo.sh` 改为 TS 启动器（`weibo.ts` + `lib/`）；references 对齐当前命令树、SDK 方法与错误码 |
| [2026-11-09](2026-11-09.md) | proot 下的 bun 缓存与安装文档（#23）；Skill 默认使用已安装的 `weibo-cli`；`scripts/weibo.sh` 增加全局 bin 回退与缓存自检 |
| [2026-11-01](2026-11-01.md) | 归档记录分页续跑（#22）与 0.7.0 装机审计修复（#21）；0.8.0 发布；文档站发布 `llms.txt` 与每页 Markdown |
| [2026-10-27](2026-10-27.md) | 0.7.0 发布与契约面稳定性审计（公开导出、类型、错误码与文档对齐） |
| [2026-10-26](2026-10-26.md) | 仓库状态巡检（0.6.0 后空档期，门禁与 Drift 全绿）；消费端桌面应用调研（老 Weibo-archiver / SDK 端口 / MyGo 能力与约束）与 POC 计划（M0–M5、Go/No-Go） |
| [2026-10-23](2026-10-23.md) | 公开输出归一化（camelCase 契约）+ 0.6.0 门禁复跑；可维护性审查落地（ArchiveService 拆分 / Stable 收紧 / 分页与门禁）；第二轮可靠性复审（限流配置校验、全局令牌桶、文档字段门禁、结构化错误、漂移巡检、覆盖率、ADR-017、TweetService 拆分） |
| [2026-10-22](2026-10-22.md) | `scripts/archive-user` 模块化重构，并迁移为 SDK `sdk.userArchive` + CLI `weibo-cli archive user`（journal 兼容、离线单测、playground 场景）；旧脚本删除 |
| [2026-10-21](2026-10-21.md) | 归档页内请求并发（评论 / 转发首页预取，分页仍串行）；`tweets.context()` / `enrich()` 独立请求并行；插件化 / 传输适配 / token 池 / 包完整性调研与文档 |
| [2026-10-20](2026-10-20.md) | 0.1.0 发布收口（CI 补强 / 正式发布 / `catalog:` 事故与 0.1.1 重发）；D3 收藏增强；Cookie 文件输入；D4/D5 图片墙+视频瀑布；ITweet v1 可选字段；媒体下载辅助；D8–D11 点赞者 / @我 / 通知 / 分组；D1/D2 归档接入；0.2 收尾（公共流式分页 / 归档媒体+增量+批量 / ProxyProvider / capabilities / 脚手架 / SKILL.md / AGENTS.md 使用速查）；首页「最新微博」`max_id` 逆向；真实归档 dogfooding + 账号级数据源守卫 + `getSession` 会话上下文；发布流水线固化（`publish.yml` + OIDC + `pnpm release`）与 0.3.0 发布 |
| [2026-10-19](2026-10-19.md) | 发布就绪审计 + Cookie 只读 `.env` + 真实 E2E 回归（18/18）+ 生态调研 |
| [2026-09-04](2026-09-04.md) | 契约冻结 P0 实施（依赖升级收口 + P0-2/P0-6 裁定 + P0-1/3/4/5/6 落地） |
| [2026-08-10](2026-08-10.md) | 契约冻结规划（第二轮 Apple 审查 → todo-contract-freeze 行动计划） |
| [2026-08-09](2026-08-09.md) | 文档体系重构：事实对齐 + Float 式文档体系（索引/术语表/ADR/postmortem 规范化/开发日志/归档）+ AGENTS.md 规范升级 |

> 更早记录：`2026-05-16.md`（原 `docs/sessions/2026-05-16.md`，为 2026-05-16 全面冲刺的会话总结，迁入本目录统一管理）。

## 记录约定

- 新的一天新建 `YYYY-MM-DD.md`；跨天工作按天分开记录。
- 一天内多条变更按时间顺序用 `##` 段落记录，同一天的多段共用该日期文件。
- 踩坑同步沉淀到 [postmortem](../postmortem/README.md)，日志里可链接引用对应编号。
- 完成阶段的规划文档移入 [archive](../archive/README.md)——历史记录，不主动读取。
- 文档目录分类见 [docs 索引](../README.md)。
