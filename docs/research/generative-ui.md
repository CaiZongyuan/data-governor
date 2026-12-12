# Data Governor 的生成式 UI 选型

2026-12-12 核对 npm 发布包、上游规范与仓库实现。**建议由平台保存版本化的项目视图，模型选择已注册的业务组件，View SDK 渲染并绑定证据。** P8 直接用固定组件展示发现与比较。P9 用相同组件对照原生 React 与 json-render，按实际生成通过率决定是否引入适配器。OpenUI 用于验证右侧会话的流式预览，保留按需加载的选择。 [项目视图与宿主](../adr/0009-independent-platform-studio-and-view-renderer.md) · [成果与证据](../adr/0010-project-evidence-outlives-sessions.md)

## 生成与渲染

**Vercel Labs json-render** 的 `@json-render/core`、`@json-render/react` 和 `@json-render/shadcn` 均为 0.24.0，Apache-2.0。用 Zod 定义组件属性和动作目录，`defineRegistry` 绑定 React 实现。SpecStream 按行传 JSON Patch，逐步形成完整 JSON。Studio 可直接复用现有控件、主题和 Mosaic 图表，另有现成的 shadcn 组件包。建议固定 0.x 依赖版本，用历史草稿验证升级后的渲染结果。 [core](https://registry.npmjs.org/@json-render/core/0.24.0) · [React](https://registry.npmjs.org/@json-render/react/0.24.0) · [shadcn](https://registry.npmjs.org/@json-render/shadcn/0.24.0) · [组件注册](https://github.com/vercel-labs/json-render/blob/main/packages/react/README.md) · [流式格式](https://github.com/vercel-labs/json-render/blob/main/apps/web/content/docs/streaming.mdx)

**Thesys OpenUI** 的 `@openuidev/react-lang` 1.3.0 和 `@openuidev/react-ui` 0.20.3 均为 MIT。前者从自定义组件库生成提示，增量解析 OpenUI Lang 并渲染。后者提供对话界面、图表、表格和表单。核对 1.3.0 的公开类型后，可直接利用 `bindSource` 与 `readSourceTarget` 定位点击对应的组件和属性。宿主仍需把属性对应到指标修订、输入版本和实际执行记录。上游变更记录中的 `LiveArtifactRenderer` 示例涉及额外集成，本文实验只使用公开的 `Renderer`。 [语言包](https://registry.npmjs.org/@openuidev/react-lang/1.3.0) · [类型定义](https://unpkg.com/@openuidev/react-lang@1.3.0/dist/index.d.mts) · [组件包](https://registry.npmjs.org/@openuidev/react-ui/0.20.3) · [上游变更记录](https://github.com/thesysdev/openui/blob/main/packages/react-lang/CHANGELOG.md)

OpenUI 官方基准先用 GPT-5.2 生成七个 OpenUI Lang 示例，再转换成其他格式。仪表盘样例中，OpenUI Lang 用了 1,226 个输出 token，json-render 的 JSONL 补丁用了 2,247 个，节省 45.4%。基准中的生成延迟是估算值。比较 Studio 实际表现还需要用同一组中文任务测首次可交互时间、完整草稿通过校验的比例和筛选响应延迟。 [基准方法与逐项数据](https://github.com/thesysdev/openui/blob/main/benchmarks/README.md)

### 候选组件、人工编辑和可操作性

`@json-render/core` 的 `experimental_composeSpec` 可以让应用先构造候选实例，预设数据绑定和动作。模型负责挑选、排列和分组。可以限制元素数、深度、每项使用次数及互斥资源，还能传入已有视图继续修改。0.24.0 包中将它标为实验接口。用本地确定性选择器验证时，目录外的选择触发拒绝。合法地省略所有子项会返回 `finish` 和空容器，所以需要独立验收业务内容。此测试没有调用在线模型。 [发布包 README](https://unpkg.com/@json-render/core@0.24.0/README.md) · [接口定义](https://unpkg.com/@json-render/core@0.24.0/dist/index.d.ts)

**UI SDK** 管理输入、选择、焦点、键盘和 Agent 操作。复用仓库锁定的 `@ui-sdk/react` 0.1.0-beta.24 以及 `packages/ui` 主题。`createAgent().snapshot()` 和 `act()` 让 Agent 找到具名控件并操作。图表选区、当前筛选和业务证据由 View SDK 补充。审批操作仍须由服务端判断调用身份。 [控件与 Agent](https://ui-sdk.dev/docs/agents) · [现有测试](../../apps/docs/src/views.test.tsx) · [现有主题](../../packages/ui/src/theme.css) · [调用权限](../../packages/daemon/src/access.ts)

**Puck** 的 `@puckeditor/core` 0.24.2 为 MIT。它支持把自有 React 组件注册成可拖放的编辑器。若用户需要直接调整版式，先验证拖动、撤销、键盘重排与保存后重开能否保留业务引用和组件 ID。编辑器可在进入编辑模式时加载。 [发布包](https://registry.npmjs.org/@puckeditor/core/0.24.2) · [Puck 源码](https://github.com/puckeditor/puck)

## 跨宿主协议

- **A2UI** 适合多个宿主各自实现原生组件。1.0 规范已稳定，`@a2ui/react` 0.17.1 为 Apache-2.0。宿主按目录渲染界面，流式接收组件和数据模型更新。各端可以定制外观，需共同维护目录语义。React 包声明 Zod `^3.25.76`，与本仓 MCP 包使用的 Zod 4 有版本差异。 [规范](https://github.com/a2ui-project/a2ui/blob/main/specification/v1_0/README.md) · [React 实现](https://github.com/a2ui-project/a2ui/blob/main/typescript/renderers/react/README.md) · [发布包](https://registry.npmjs.org/@a2ui/react/0.17.1) · [本仓依赖](../../packages/mcp/package.json)
- **AG-UI** 适合让多个 Agent 运行时向一个前端传递文本、工具调用和共享状态。1.0 规范已冻结，`@ag-ui/core` 与 `@ag-ui/client` 均为 1.0.5，MIT。事件流可承载视图更新，组件目录与视觉样式由渲染层提供。 [协议](https://github.com/ag-ui-protocol/ag-ui/blob/main/README.md) · [core](https://registry.npmjs.org/@ag-ui/core/1.0.5) · [client](https://registry.npmjs.org/@ag-ui/client/1.0.5)
- **MCP Apps** 适合在支持该扩展的外部助手中嵌入完整分析界面。2026-01-26 稳定规范用 `ui://` 关联工具与 HTML 资源，宿主通过沙箱 iframe 和 JSON-RPC 交互。`@modelcontextprotocol/ext-apps` 2.0.4 依赖拆分后的 MCP 2.x 包，1.7.5 的 SDK 要求 `^1.29.0` 覆盖本仓 1.32.2。npm 将 2.0.4 标为 MIT，上游仓库正在向 Apache-2.0 迁移。 [规范](https://github.com/modelcontextprotocol/ext-apps/blob/main/specification/2026-01-26/apps.mdx) · [2.0.4](https://registry.npmjs.org/@modelcontextprotocol/ext-apps/2.0.4) · [历版依赖](https://registry.npmjs.org/@modelcontextprotocol/ext-apps) · [许可说明](https://github.com/modelcontextprotocol/ext-apps/blob/main/LICENSE) · [本仓依赖](../../packages/mcp/package.json)

## ClinMesh 的分层实践

下表源码相对本地检出目录 `D:/Projects/Agents/clinmesh`。ClinMesh 的 OpenUI 为 1.2.0，实验使用 1.3.0。借鉴时需要验证版本差异。

| 层 | 已核对的做法 | 来源文件 |
| --- | --- | --- |
| 对话组件 | `cm-openui-v2` 注册宿主组件与受限操作，兼容 v1。宿主决定金额排版、颜色、空值和容器宽度 | `pnpm-workspace.yaml:21`、`packages/contracts/src/openui.ts:3`、`apps/web/src/features/assistant/openui/openui-library.tsx:68` |
| 输出检查 | 服务端校验程序和组件签名，限制 64 KiB、120 条语句、2,000 个节点、16 层深度。客户端保留最后可用画面，未知版本显示文本摘要 | `apps/server/src/modules/agent-runtime/domain/openui-validator.ts:838`、`apps/web/src/features/assistant/openui/openui-renderer.tsx:141` |
| 多页应用 | 页面清单组合数据查询、原生组件和 OpenUI 区块。自定义 TSX 在隔离的 iframe 中通过消息调用宿主 | `apps/web/src/features/applications/app-host-view.tsx:364`、`docs/decisions/implemented/architecture/2026-12-03-agent-native-application-platform.md:23` |

## 本机对照实验

Windows x64，i7-12700H，Node 24.18.0，Chromium 156.0.8078.4，React 19.2.3，Zod 4.6.7，esbuild 0.27.7 生产压缩。依赖安装在仓库外。三组都包含相同的 React、UI SDK 按钮、Agent 操作和六指标组件。金额由宿主用固定的北辰零售样例提供。每次切换两个指标的截止日，断言净额在 11,560,000 元和 11,596,240 元之间切换。 [对账场景](../data-governor.md#163-首个官方项目模板)

对每条路径测五轮，轮换执行顺序。每轮每种操作预热 10 次、采样 60 次。计时从接收完整文本开始，到解析、React 同步提交、指定指标出现并读取布局高度结束。每轮使用最近秩百分位，下表取五轮百分位的中位数。重新挂载复用已加载的 JS 与组件目录。数据不包含模型生成、网络、数据库、Mosaic 绘制或浏览器最终上屏时间。

| 路径 | 整个样例 gzip 字节 | 重挂载 p50 / p95 毫秒 | 改两项 p50 / p95 毫秒 |
| --- | ---: | ---: | ---: |
| 原生 React，逐项 Zod 校验 | 191,519 | 0.8 / 1.4 | 0.4 / 0.8 |
| json-render 0.24.0，结构与目录校验 | 215,211 | 1.0 / 1.5 | 0.5 / 1.0 |
| OpenUI 1.3.0，自定义组件库与默认解析 | 226,424 | 1.3 / 2.0 | 0.5 / 0.9 |

<details>
<summary>逐轮结果与复测方法</summary>

表内每一项为该轮的 p50 / p95，单位毫秒。三个入口共用原生 React 宿主、`Group` 容器、六个 `Metric` 和一个 UI SDK 追溯按钮。原生路径逐项校验 JSON 数组，json-render 路径用 `defineCatalog`、`defineRegistry` 和 `JSONUIProvider`，OpenUI 路径用 `defineComponent`、`createLibrary` 和关闭工具调用的 `Renderer`。各入口分别打包，gzip 统计包含相同的测试驱动。

| 轮次与顺序 | 原生重挂载 | JSON 重挂载 | OpenUI 重挂载 | 原生更新 | JSON 更新 | OpenUI 更新 |
| --- | --- | --- | --- | --- | --- | --- |
| 1 原生、JSON、OpenUI | 0.9 / 1.4 | 1.3 / 5.7 | 5.0 / 7.9 | 0.4 / 1.2 | 0.6 / 2.6 | 0.6 / 2.7 |
| 2 OpenUI、JSON、原生 | 0.8 / 1.6 | 1.1 / 1.5 | 1.4 / 2.8 | 0.4 / 1.3 | 0.5 / 0.8 | 0.5 / 0.8 |
| 3 JSON、原生、OpenUI | 0.8 / 1.6 | 0.9 / 1.5 | 1.2 / 2.0 | 0.4 / 0.8 | 0.5 / 1.0 | 0.5 / 1.3 |
| 4 原生、OpenUI、JSON | 0.7 / 1.2 | 1.0 / 1.7 | 1.2 / 1.8 | 0.4 / 0.7 | 0.5 / 0.9 | 0.5 / 0.9 |
| 5 JSON、OpenUI、原生 | 0.7 / 1.4 | 1.0 / 1.5 | 1.3 / 1.9 | 0.4 / 0.7 | 0.5 / 1.0 | 0.5 / 0.9 |

每轮在同一 Chromium 实例里逐个新开页面，使用 1280 × 800 视口。重挂载计时前清空 React 根节点。切换口径时沿用根节点并重送完整定义。每十次操作后让出一帧，剔除各组前十次。第一轮的尾延迟偏高，不能据此推断生产环境排名。

</details>

三个样例在 320、390、1280 像素宽度下均无页面横向溢出。390 和 1280 像素各自的三张截图 SHA-256 完全相同。Enter 和 `createAgent().act()` 均能触发同一个追溯按钮。画面一致的前提是共用组件、数据和布局，实验没有评价模型自主设计版式的审美。不同路径的校验职责也有差异，包体为实验入口整体大小，正式 Studio 的增量需要单独构建后测量。

| 故障注入 | json-render 路径 | OpenUI 路径 | 项目侧要求 |
| --- | --- | --- | --- |
| 六项中的一个组件名未知 | `validateSpec` 通过，`catalog.validate` 失败，预检拦截 | 报 `unknown-component`，显示剩余五项 | 正式对账页要求总额及所有调整项齐全 |
| 数字属性改为字符串 | 结构检查通过，目录校验拦截 | 报 `type-mismatch`，显示剩余五项 | 同时检查属性、字段类型和业务单位 |
| 在完整文本的 60% 处截断 | JSON 解析失败 | 显示前三项 | 临时预览标明生成中，结束后缺项保留上一版正式结果 |

故障测试以完整字符串直接送入各自入口，未模拟 JSONL 逐补丁传输。正式视图应在发布前校验所有引用、必需组件、动作权限和业务等式。局部图表失败时可展示同口径明细及错误说明。失效或过期的数值要显示实际数据时间，禁止用零代替缺失值。

## 项目视图如何落地

| 请求 | 生成器可以决定 | 宿主必须保证 |
| --- | --- | --- |
| “这 36,240 元怎么来的？” | 在右侧生成简短解释、截止日比较和证据入口，可选 OpenUI 流式预览 | 日期、金额、订单引用来自已验证的查询。未完成时标记预览，缺数时给出可读原因 |
| “把调查做成财务月报，以后每月看” | 选择对账布局、差额图、退款明细和复核动作，生成新视图或按稳定 ID 提交小范围修改 | 绑定审批后的指标定义，展示版本差异，保留人工调整。再次打开已应用页面时直接渲染登记的定义 |
| “增加一个有拖动交互的专用补货模拟器” | 优先配置已注册模拟组件，超出能力再提交隔离代码草稿 | 校验允许的输入、依赖、资源消耗和消息。宿主拥有凭据与正式发布操作。组件失效时仍可检查参数、数据和上次有效结果 |

**组件目录的粒度。** 让模型选择“差额分解”“双口径比较”“证据明细”“待确认事项”等完整业务组件。宿主负责对齐单位、负数颜色、空值、排序、可访问名称与窄屏折叠方式。生成器可选择布局意图和主次关系。普通视图的输入仅包含组件标识、数据绑定、参数和预先声明的操作，金额与 SQL 执行权限由平台掌握。 [UI Stacks](https://github.com/nazmijavier/uistacks) · [视图与审批](../adr/0008-agent-clients-share-workspace-authority.md)

**自定义代码的边界。** 独立编译并冻结依赖，隔离页面只接收被授权的数据结果和可调用动作。用会话绑定的消息通道校验操作、参数与工作区，每次写入重新检查权限。可移植快照附带可复核的静态结果。iframe 负责隔离页面访问，CPU 密集计算仍需可终止的工作线程或进程，超时后释放查询和视图资源。 [浏览器 iframe](https://developer.mozilla.org/en-US/docs/Web/HTML/Reference/Elements/iframe) · [消息通道](https://developer.mozilla.org/en-US/docs/Web/API/MessageChannel) · [Worker 终止](https://developer.mozilla.org/en-US/docs/Web/API/Worker/terminate)

**性能优先级。** 现有约 296 万行出租车样本的联动实验在特定热缓存条件下，菜单与图表交互的 p95 为 82.0 至 102.3 毫秒。其口径包含查询和两帧绘制，与本次六指标组件的同步布局计时不同。优先按绑定合并重复查询、取消过期请求、推迟屏外图表、限制明细分页。大数据通过 DuckDB 聚合和 Arrow 传输，模型只接收任务需要的摘要与资源引用。 [Mosaic 实验](p4-01-mosaic-arrow-windows.md) · [查询会话](../../packages/daemon/src/dashboard.ts) · [Arrow 传输边界](../../packages/protocol/src/dashboard.ts)

### 选择生成器前的验证

同一批中文业务请求分别交给固定模板加工具参数、json-render 受限候选组合、OpenUI 自定义目录。每组覆盖对账、趋势调查、质量事故、局部改版、持久化重开和权限变化。锁定模型版本、输入数据和响应预算，记录系统提示与输出总 token、首个可用结果耗时、首次通过率、修复次数和总成本。把生成失败、有效但缺项、金额错误和视觉问题分别统计。记录每次失败的原始定义及对应版本，供升级复测。

视觉验收比较同一任务的结果。让评审者在隐藏生成器名称的条件下找到主要结论、解释单位和截止日、定位证据并完成修改。记录完成率、耗时和误读点。对通过的视图保存各尺寸截图，模拟长中文、空数据、大额数字和局部故障。正式选型以这些任务结果为依据。 [工程计划与验收建议](../p7-p13-agent-native.md)

以现有仪表盘为例，模型只需选择表格、柱状图、折线图、字段和筛选条件。生成期间展示草稿，结束后校验字段与聚合方式，由 `createSpec` 生成 Mosaic 配置，经 `dashboardDefinitionSchema` 校验后预览。用户应用时按修订号保存，数据查询与写入继续走平台授权。这样切换生成工具时，历史仪表盘仍可按原有协议打开。 [仪表盘协议](../../packages/protocol/src/dashboard.ts) · [Mosaic 配置](../../apps/studio/src/dashboard/spec.ts) · [授权规则](../adr/0008-agent-clients-share-workspace-authority.md)
