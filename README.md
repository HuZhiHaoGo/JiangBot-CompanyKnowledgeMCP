# 股份公司知识库 MCP 与 DSH 引用展示插件

当前插件版本为 **0.11.18**，面向 **匠宝 Harness 0.2.2-rc.1**，并声明兼容 `0.2.2-alpha.2`。插件提供公司知识库检索和引用展示。模型读取命中切片的正文和表格，员工可在来源卡片中查看图片和原文。

可通过 `+` 菜单或输入 `/` 选择「公司知识库」，也可以直接使用 `/公司知识库`。插件支持按会话持续显示可移除来源标签、程序先检索再交给模型、模型自动检索，以及来源展开、切片全文、切片详情、HTML/GFM 表格、工程表达式保留、图片预览/放大/下载、内容复制、加载与失败状态、磁盘快照和图片缓存。

检索证据不足时，插件可使用匠宝当前会话已确认的内网模型复核问法和候选切片，必要时改写问题并补充检索。使用自动目录时，新增授权库可在完成索引和目录刷新后参与检索。多国或多事项问题分别核对证据。 [语义复核和内网验收步骤](docs/使用与维护手册.md#检查检索证据与校准阈值)

左侧「知识库目录」可浏览授权库的文档、按名称筛选、查看基本信息和连续滚动原文。Windows x64 离线包包含 PDF.js 和 Excel 解析组件。Excel 在面板内直接查看，Word 和 PPT 由匠宝内置服务转换，PDF、Markdown 和纯文本直接预览。 [配置和验收步骤](docs/使用与维护手册.md#知识库目录与原文预览)

PDF 查看器最多同时读取两个分块，遇到服务繁忙时自动重试最多两次。加载失败时，诊断日志会记录具体阶段和错误码。 [预览进度与权限说明](docs/使用与维护手册.md#预览进度与权限说明)

会话顶部的「引用文档」汇总当前会话各轮的公司知识库文档。点击文档名打开原文，点击「查看引用」返回对应轮次。点击回答正文的引用编号链接，先查看命中的切片，再按需打开原文。每轮的「参考来源」可展开切片、表格和图片。 [会话引用使用方法](docs/使用与维护手册.md#会话引用文档)

## 安装、使用与开发入口

| 目的 | 从这里开始 |
| --- | --- |
| 安装或升级匠宝插件 | 取得 Windows x64 离线 ZIP，解压后从「插件管理」添加 `plugin` 目录。 [内网快速安装](#内网快速安装) |
| 提问、查看来源和原文 | 在会话中选中「公司知识库」，答复后展开「参考来源」核对切片。 [提问与查看来源](docs/使用与维护手册.md#提问与查看来源) |
| 修改代码、测试或重新打包 | 在源码目录按锁文件准备依赖，再构建和测试。 [源码开发](#源码开发) |

- 演示模式使用合成资料。正式环境的目录、检索和模型联调需要使用可访问公司平台和内网模型的环境。
- 当前实现**只读知识检索与展示**，不执行公司工作流，不运行任意外部函数。工作流接入需要具体业务流程和中断样例，未作为已完成能力交付。
- 插件自带针对本服务的标准 MCP 客户端桥接，将模型输出与界面 `meta` 分开。**不要再同时配置同名通用 MCP 桥接，否则工具名称会冲突。**
- 图片在对应工具结果的“参考来源”中展示。不会自动把 DSH 原生回答里的普通 `[编号]` 改造成可点击的匠宝引用按钮。

## 内网快速安装

交付文件为 `offline/0.11.18/dsh-mcp-tbea-knowledge-win-x64.zip`。包内已包含 Windows x64 Node.js、插件和 MCP 构建产物，可解压后直接安装。通过源码获取项目时，可从交付渠道取得 ZIP，或按[离线打包](#离线打包)自行生成。

1. 解压完整 ZIP。原样安装使用演示模式。首次部署正式环境时，管理员在安装副本的 `plugin\config\example.json` 中填写公司配置。 [正式环境配置](docs/使用与维护手册.md#正式环境配置)
2. 在匠宝 `desktop` 的「插件管理」中添加解压后的 `plugin` 目录并启用。首次启用会在实际 `DSH_HOME` 下生成 `dsh-mcp-tbea-knowledge.json`。Windows 默认 Harness 目录为 `%APPDATA%\dsh-desktop\harness`。已有安装继续读取 Harness 根目录中的生效配置。
3. 停止手动启动的旧知识服务，从系统托盘完全退出并重新打开匠宝。在解压目录运行下方诊断，核对实际安装版本、配置位置和 MCP 握手。出现旧版路径或 `ENOENT` 时，按手册中的升级步骤排查。 [升级或卸载重装](docs/使用与维护手册.md#升级或卸载重装)
4. 在输入框通过 `/公司知识库` 选中知识库后提问。从左侧「知识库目录」打开文档，核对原文预览。

~~~powershell
powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\Doctor.ps1 -Desktop
~~~

普通 Harness Profile 可在对应终端执行 `powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\Install-Plugin.ps1 -Profile web`。独立 MCP 继续使用 `config/local.json`。 [升级、配置和排错](docs/使用与维护手册.md#安装与升级)

脚本仅为当前进程设置执行策略，不修改系统执行策略。若组织策略禁止脚本，请由管理员按内网规范执行。

## 源码开发

源码开发需要 **Node.js 24.9.0 或更高版本**。从 Git 克隆后，在可访问依赖源的环境运行 `npm ci`，按 `package-lock.json` 安装完整依赖。PDF.js 和 Excel 解析包等依赖由安装步骤补齐。

~~~powershell
npm ci
npm run build
npm test
~~~

在纯离线环境开发时，可迁入在 Windows x64 上准备的完整 `node_modules`，或使用完整 npm 缓存执行 `npm ci --offline`。已有完整依赖的开发目录可从 `npm run build` 开始。 [附带 Node 的构建方法与界面测试](docs/使用与维护手册.md#构建测试与调试)

| 命令 | 用途 |
| --- | --- |
| `npm run typecheck` | 检查服务端和插件的 TypeScript |
| `npm run build` | 做类型检查，构建 MCP、诊断工具、演示页和匠宝插件 |
| `npm test` | 运行单元测试和本地 MCP 集成测试，先执行构建 |
| `npm run test:ui` | 在浏览器验证引用、目录、PDF 和 Excel 预览 |
| `npm run init`、`npm start`、`npm run doctor` | 初始化本地配置、启动独立 MCP 和检查服务。正式模式的诊断验证本机握手 |

## 离线打包

在 Windows x64 源码目录执行以下命令。打包会重新构建，并生成带运行时和文档的完整 ZIP。离线测试从临时目录解压并验证 MCP、插件启动和预览资源。

~~~powershell
npm run pack:offline
npm run test:offline
~~~

打包完成后，`offline/<版本>/` 下会同时生成运行目录和 ZIP，可用完整 ZIP 交付。单独部署 ZIP 的电脑可直接使用包内运行时。 [打包步骤及 SHA-256 核对](docs/使用与维护手册.md#生成下一版离线交付)

## 目录与修改位置

| 目录 | 用途 |
| --- | --- |
| `src/contracts.ts` | MCP 服务配置、引用、图表、快照结构 |
| `src/platform.ts` | AK/SK 签名、平台目录、检索与详情、受限图片下载 |
| `src/documents.ts`、`src/library-browser.ts` | 文档目录、游标续取、权限校验、临时预览 |
| `src/document-renderer.ts`、`src/preview-content.ts` | 文档转换、滚动预览页、静态网页归档处理 |
| `src/normalize.ts` | 切片图文分离、表格解析、模型文字投影 |
| `src/knowledge.ts` | 工具定义、授权范围、检索快照、详情与图片刷新 |
| `src/retrieval.ts` | 逐库检索、部分失败、跨库排序和证据去重 |
| `src/evidence.ts` | 算术题误触发拦截、主题和对象核对、部分证据识别 |
| `src/catalog-summary.ts` | 将授权目录转换为限长的主题摘要 |
| `src/store.ts` | 快照与图片持久化、磁盘配额 |
| `src/server.ts` | 标准 Streamable HTTP MCP 与内部展示接口 |
| `plugin/src/host.mjs` | DSH MCP 桥接、工具输出/meta、鉴权 RPC |
| `plugin/src/service-manager.mjs` | 自动启动、端口身份核对、共享实例及退出清理 |
| `src/runtime.ts` | 运行版本与鉴权后的配置身份 |
| `src/shared-tasks.ts` | 图片/切片任务去重与多窗口取消隔离 |
| `tsconfig.json` | 服务端和插件 TypeScript 检查配置 |
| `plugin/src/selection.mjs` | 会话来源开关持久化、模型调用前强制检索 |
| `plugin/src/composer.mjs` | `+` 菜单和 `/` 命令入口、来源界面状态、历史引用节点 |
| `plugin/src/client.jsx` | 来源、表格、图片及详情交互 |
| `plugin/src/cited-documents.ts`、`plugin/src/cited-documents-view.tsx` | 汇总会话引用和定位轮次 |
| `plugin/src/library-browser.tsx` | 左栏对应的目录页、文档元数据和连续预览 |
| `plugin/src/pdf-viewer.tsx`、`plugin/src/pdf-range.ts` | PDF 首屏、分块读取、取消和重试 |
| `plugin/src/style.css` | 插件样式，全部限制在 `tbea-` 类名下 |
| `DSH_HOME/dsh-mcp-tbea-knowledge.json`、`config/local.json` | 分别为匠宝 `desktop` 和独立 MCP 的本机配置 |
| `DSH_HOME/dsh-mcp-tbea-knowledge-data/`、`data/` | 桌面版和独立 MCP 的默认数据目录，迁移旧引用时以实际 `dataDirectory` 为准 |
| `docs/使用与维护手册.md` | 安装、配置、使用、排错、卸载及验收 |

## 已知边界

- 选中“公司知识库”时，每次新文字提问由程序先调用 MCP。未选中时，`autoRetrieveKnowledge: true` 允许模型按需检索，设为 `false` 则仅在手动选中后检索。改配置后完全重启匠宝。 [设置按需查库或仅手动查库](docs/使用与维护手册.md#设置按需查库或仅手动查库)
- 来源选择按会话保存，直到手动取消；新会话默认不选中。已在进行中的检索不因移除标签而取消，需要使用 DSH 的停止按钮。
- 正式模式支持按项目自动发现目录，也可用静态清单限定知识库。可查范围由管理员配置的知识库凭据和库清单决定，员工个人的文档权限仍待接入。启用自动目录前先核对凭证的授权范围。 [正式环境配置](docs/使用与维护手册.md#正式环境配置)
- 每次逐库检索的候选数量受 `retrieval.perLibraryTop` 限制，默认每库最多取 3 条。若目标切片始终未进入候选，先核对平台索引、所问术语和平台返回结果。 [检索参数与证据校准](docs/使用与维护手册.md#检索参数)
- 仅下载平台同源 HTTPS 的 PNG/JPEG/WebP/GIF；不执行原始 HTML，不跟随图片重定向。SVG/TIFF 等格式保留失败提示，后续需安全转换。
- 图片首次展开来源时下载并持久缓存。未打开就过期的链接会尝试刷新只读切片详情；平台不返回有效新链接时，显示错误与重试按钮，不保证所有图片永久可用。
- 达到缓存配额时明确报错，不静默删除历史数据。备份后由管理员清理或增加配额。
- 本服务仅监听 `127.0.0.1`，是个人验证方案。多人集中部署需另行增加可信身份、按用户授权、TLS 与审计，不能直接改为监听所有网卡。

技术依据：[固定版本工具展示接口](https://github.com/deepseek-ai/deepseek-harness/blob/f3803c96974ad4a94195fb97e5c637e9c2a3afe3/packages/client/ui-tool/README.md)、[工具输出与 presentationMeta](https://github.com/deepseek-ai/deepseek-harness/blob/f3803c96974ad4a94195fb97e5c637e9c2a3afe3/packages/core/tools/src/contracts.ts)、[DSH Desktop 插件开发](https://github.com/anywhere-labs/dsh-desktop/blob/master/docs/plugin-development.md)。
