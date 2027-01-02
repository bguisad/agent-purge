# magpie 网关插件

可选集成，可改写经过 magpie 网关的请求提示词，并管理项目与全局 Markdown 规则文件。人设、账本和还原备份与 CLI 共用。

`agent-purge` npm 包同时提供 CLI 与 Magpie 插件入口，源码安装支持仓库根目录或本目录。

## 安装

```bash
magpie plugin add agent-purge
magpie plugin list
```

从源码安装也可以使用以下命令。

```bash
git clone https://github.com/ZiChuanLan/agent-purge
magpie plugin add /path/to/agent-purge
magpie plugin list
```

插件包包含所需的 `lib/` 和页面文件，首次运行会初始化人设。本地人设清单随服务读取，无需重新生成页面文件。

插件读取 `~/.agent-purge/`，也支持 `AGENT_PURGE_HOME`。切换 CLI 人设后，下一个经过网关的请求读取新设置。插件页设置会写入 magpie options。打开页面时，Magpie 自动启动监听 `127.0.0.1` 的插件服务，默认端口为 `7791`，可通过 `port` 配置调整。

## 架构

- `hooks.js`（Bun `magpie.hooks`）：读取 `state.json`（按 stat 指纹缓存）与人设文件，判定总开关、Agent 范围（含多跳转发时的 `ctx.caller.agent`）和直连模型规则。
- `middleware.js`（moejs `magpie.middleware`，无 `node:*` 依赖）：在 `onRequest` 立即剥离内部临时键，在 `onProvider` 对路由组（`group/*`、`auto/*`）与桌面别名按实际命中的上游 `model` 或 `providerId/model` 执行对应人设规则（或兜底人设），每次重试互不污染。
- `lib/rewrite.mjs`：纯 JS 四协议改写逻辑，被 `hooks.js` 与 `middleware.js` 共同复用；与主仓 `lib/rewrite.mjs` 的 `stripIdentity` / `stripPiDocs` 保持一致，并在 `replace` / `strict` 下同步清洗 Anthropic `messages[].role="system"` 及 Chat 尾随 `system` / `developer` 消息。
- `index.mjs` 与 `service.mjs` 启动本地页面和规则服务，通过主仓 `lib/rules-api.mjs` 复用主控制台的规则文件接口。文件写入继续使用事务锁、SHA 冲突检查、托管块、备份还原与操作记录。
- `page/`：复用 magpie 注入的 `--magpie-*`（含壁纸场景的 `--magpie-pane` / `--magpie-card`）与 `page/icon.svg`；经由只读权限 `providers:list`、`usage:summary`、`usage:day` 补全模型/路由组联想与活跃 Agent 芯片（旧宿主或未授权时静默降级）。

## 配置

```bash
magpie plugin options agent-purge '{"mode":"append"}'
```

上述插件名用于 npm 安装，源码路径安装使用 `magpie plugin list` 显示的实际标识。

| 字段 | 用途 |
|---|---|
| `port` | 本地管理服务端口，默认 `7791` |
| `mode` | `off` / `strict` / `replace` / `append` |
| `persona` | 人设标识 |
| `agents` | 限定生效的执行器（白名单），例如 `["claude","codex"]` |
| `disabledAgents` | 排除的执行器（跳过放行），例如 `["claude"]` |
| `modelPersonas` | 按模型正则自动路由人设 `[{"match":"claude","persona":"terse","mode":"append"},{"match":"^zcode/","persona":"neutral"},{"match":"gpt-4o","persona":"__off__"}]` |
| `modelPersonasAgents` | 仅对列表内 Agent 启用 `modelPersonas`，为空或省略时对所有已启用 Agent 生效 |
| `gatewayTimeoutMs` | 异步钩子超时预算（默认 `1500` ms） |

人设优先级：`options.persona`（显式手动指定） > `modelPersonas`（按顺序大小写不敏感正则匹配 `body.model || ctx.model`，未直接命中组名时延迟到 `onProvider` 匹配上游 `model` 与 `providerId/model`，`"__off__"` 表示该模型跳过注入） > `state.json`（含分家 `overrides`）。单条规则可附带 `mode`（`replace` / `append` / `strict` / `off`）覆盖非 `off` 全局模式；总暂停、`off` 与 `agents`/`disabledAgents` 过滤始终优先。

```json
{
  "mode": "replace",
  "modelPersonas": [
    { "match": "claude", "persona": "terse", "mode": "append" },
    { "match": "gpt-4o", "persona": "__off__" }
  ],
  "modelPersonasAgents": ["claude", "codex"]
}
```

插件管理页复用主控制台的 `tool-card` 卡片、细边框、小圆角、选中与悬停效果。“人设”页保留原有卡片、软件范围开关、导入和模型规则，“规则文件”页提供文件卡片与操作预览。

管理页提供生效范围配置（全部生效 / 仅勾选生效 / 排除勾选）、分类筛选、`按模型指定人设` 折叠面板（含宿主模型/路由组联想、试测高亮、单规则模式、正则校验、排序、单模型关闭与一键恢复跟随）、导入人设单个/全部删除、配置 JSON 复制（`magpie.copy`）、切回标签页自动同步 `options`（`magpie.onVisibility`）以及 `options_too_large` 明确提示。处理 Anthropic 请求时，若原请求启用了 `cache_control` 且总断点数小于 4（或在 `replace` 清空带缓存标记的身份块时顺移），会自动保留或补充缓存断点（保留原 `ttl`）。

`off` 不改请求；`strict` 替换可控 system 文本；`replace` 近似删除身份行后放入人设；`append` 将人设置于宿主文本**之前**，与 CLI 的后置位置不同。

## 规则文件

打开“规则文件”，选择项目目录或全局目录，并指定写入的人设。项目目录接受运行 Magpie 那台电脑上的文件夹路径，全局目录使用主项目登记的各软件配置路径。人设下拉包含本地人设和插件导入项。

项目文件按 `AGENTS.md`、`CLAUDE.md`、`QWEN.md`、`AGENT.md`、`.clinerules`、`.roorules` 分组，卡片展示路径与全部读取方。点击“预览写入”或“预览移除”后核对差异，再确认操作。写入在原文末尾追加托管块，移除按主项目备份恢复原字节，块外的后续编辑继续保留。

规则操作沿用主项目的暂停状态与共享文件处理，同一文件的多个读取方由同一接口管理。插件调用文件事务入口，软件的网关注入范围由人设页配置。操作记录按项目和全局范围展示。在 Magpie Web 中，页面通过 `magpie.page.service` 访问服务器上的管理服务。

## 边界与测试

GitHub 仓库使用 `magpie-plugin` topic，根 `package.json` 声明页面、请求钩子、中间件与 `magpie-page` 关键词，npm 的 repository 指向本仓库。Magpie 的未审核发现会读取这些公开元数据，完整目录更新后可搜索 Agent Purge 或 agent-purge。npm 实时搜索与手动安装也使用同一个包。

- 只处理经过网关的请求，不能修改客户端已经固定的行为或未经过网关的流量。
- strict 会移除原 system 中的工具说明文本；不等于清空独立的结构化工具定义。
- 本地文件查询与写入由插件服务处理，页面通过 Magpie 桥接继续读写自身配置。服务按运行账户的文件权限访问规则目录，读取和写入接口校验页面会话。
- 单独运行插件回归（不依赖 magpie）：

```bash
node test/magpie/hooks.test.mjs
node test/magpie/page.test.mjs
node --test test/magpie-rules.test.mjs
```

[主项目](../README.md) · [使用指南](../docs/reference/cli.md)
