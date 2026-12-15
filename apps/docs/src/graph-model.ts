import { components } from './design.ts';

export interface GraphNode {
  id: string;
  label: string;
  subtitle: string;
  layer: string;
  summary: string;
  responsibility: string;
  path: string;
  route: string;
  position: { x: number; y: number };
}

export interface GraphConnection {
  from: string;
  to: string;
  label: string;
}

function moduleNode(id: keyof typeof components, x: number, y: number, layer: string, subtitle: string, responsibility: string, route: string): GraphNode {
  const component = components[id];
  return { id, position: { x, y }, layer, label: component.name, subtitle, summary: component.note, path: component.path, responsibility, route };
}

export const systemNodes: GraphNode[] = [
  moduleNode('studio', 0, 0, '操作入口', '浏览器 / Electron', '用操作者会话导入数据、授权执行和批准提交。浏览器通过 Daemon 的同源接口读取目录。', '/docs/product/'),
  moduleNode('cli', 200, 0, '操作入口', '命令行', '把命令和明确的版本引用转换成请求。操作者与 Agent 通过各自身份调用相应命令。', '/docs/cli/'),
  moduleNode('mcp', 400, 0, '操作入口', 'stdio / JSON-RPC', '从标准输入接收工具调用，用 Workspace 凭据读取目录、运行受限查询和生成深链。', '/docs/mcp/'),
  moduleNode('pi', 600, 0, '操作入口', '会话扩展', '把 Workspace 和 Pi session UUID 带到 Daemon。操作者提交的反馈返回绑定会话。', '/docs/pi/'),
  moduleNode('client', 400, 102, '请求层', '发现与 HTTP', '读取本地 Daemon 的发现记录，附上对应身份并解析协议响应。CLI、stdio MCP 和 Pi 使用这个适配层。', '/docs/agent/'),
  moduleNode('daemon', 200, 204, '进程边界', '本地服务', '校验身份和 Workspace 范围，协调项目修订、任务执行与版本提交。Studio 的助手服务按需在独立进程运行，通过平台核验工具请求。', '/docs/decisions/local-writes/'),
  moduleNode('core', 400, 312, '领域层', '版本与治理', '管理 Dataset Version 和定义修订。在批准时核对目标版本，使用同一事务登记提交结果与 Run 状态。', '/docs/decisions/version-conflicts/'),
  moduleNode('catalog', 0, 424, '执行与存储', '持久目录', '保存元数据、修订、运行状态和提交意图，用于重启恢复与核对。', '/docs/decisions/local-writes/'),
  moduleNode('compute', 200, 424, '执行与存储', 'SQL 与质量检查', '在受限查询连接中读取固定版本。治理候选由独立步骤检查，输出质量报告。', '/docs/workflow/'),
  moduleNode('storage', 400, 424, '执行与存储', 'Parquet / S3', '管理工作空间中的固定文件以及可选托管对象。审批后通过相应适配器提交结果。', '/docs/s3/'),
  moduleNode('asset', 600, 424, '交付边界', '打包与复核', '写入清单和固定数据文件。接收方导入时检查指纹、身份和质量证据，并建立自己的本地引用。', '/docs/decisions/asset-identity/'),
];

export const systemConnections: GraphConnection[] = [
  { from: 'studio', to: 'daemon', label: '同源 HTTP / 操作者会话' },
  { from: 'cli', to: 'client', label: '执行命令或以 Agent 身份读取' },
  { from: 'mcp', to: 'client', label: '调用只读资源工具' },
  { from: 'pi', to: 'client', label: '调用工具及反馈读取' },
  { from: 'client', to: 'daemon', label: '发现服务并提交请求' },
  { from: 'daemon', to: 'core', label: '验证身份后调用 Workspace 操作' },
  { from: 'core', to: 'catalog', label: '记录版本、审批和提交意图' },
  { from: 'core', to: 'compute', label: '查询、转换和验证' },
  { from: 'core', to: 'storage', label: '定位和提交数据文件' },
  { from: 'daemon', to: 'asset', label: '调用导入、导出及复核' },
];

function resource(id: string, label: string, subtitle: string, x: number, y: number, summary: string, responsibility: string, path: string, route: string): GraphNode {
  return { id, label, subtitle, layer: 'Workspace 资源', position: { x, y }, summary, responsibility, path, route };
}

export const resourceNodes: GraphNode[] = [
  resource('workspace', 'Workspace', '数据与定义的边界', 0, 0, '组织目录、治理定义、分析和交付结果。', '生产方和接收方可以各自拥有独立的 Workspace，包中来源身份与本地资源 ID 分开保存。', 'packages/core/src/workspace.ts', '/docs/concepts/#workspace'),
  resource('dataset', 'Dataset', '稳定的粒度与业务含义', 200, 0, '同一 Dataset 可以拥有多个已提交版本。', '原始和清洗后的逐笔记录可以是同一个 Dataset 的不同版本。按日汇总应选择独立 Dataset。', 'packages/core/src/database.ts', '/docs/concepts/#dataset-version'),
  resource('revision', 'Pipeline 修订', '转换、输入与输出', 600, 0, '登记后可按具体修订授权执行。', '运行时固定修订、数据版本和规则。重新登记定义会创建独立的修订。', 'packages/protocol/src/resource.ts', '/docs/decisions/revisions/'),
  resource('version', 'Dataset Version', '已提交的数据状态', 200, 118, '导入或批准提交后出现，可被明确引用。', '分析使用 Dataset ID 和版本 ID。读取历史版本时继续使用当时的数据。', 'packages/core/src/index.ts', '/docs/concepts/#dataset-version'),
  resource('contract', 'Contract', '质量规则', 400, 118, '描述候选需要满足的数据规则。', '错误级规则失败时无法批准。接收方可以使用包中携带的规则重新检查本地数据。', 'packages/compute/src/quality.ts', '/docs/workflow/'),
  resource('run', 'Run', '授权、验证与审批', 600, 222, '执行一个确定的 Pipeline 修订。', '等待批准期间保留候选与报告。批准时核对目标版本，提交成功才向目录发布新数据。', 'packages/core/src/runs.ts', '/docs/workflow/'),
  resource('query', 'Query', 'SQL 和参数', 0, 222, '绑定一个 Dataset Version 的可复跑分析。', '保存新的 Query 修订不会改写之前的 SQL 和数据引用。', 'packages/protocol/src/resource.ts', '/docs/cli/#query-run'),
  resource('dashboard', 'Dashboard', '图表、布局与筛选', 200, 222, '围绕固定版本保存的可视化分析。', '打开保存的修订时保留原始版本。更换版本时显式保存新修订。', 'packages/protocol/src/dashboard.ts', '/docs/dashboard/'),
  resource('asset', 'Asset', '数据、查询与质量证据', 0, 344, '封装固定数据、查询、规则、报告、来源和许可。', '同一个包重复导入时复用该 Workspace 的已有记录。跨 Workspace 时保留来源身份。', 'packages/asset/src/index.ts', '/docs/decisions/asset-identity/'),
  resource('receiver', '接收方 Workspace', '本地导入与复核', 0, 447, '导入 Asset 后可通过本地固定版本复查。', '以接收方记录中的数据版本重跑 SQL 和质量规则，并对照来源证据。', 'packages/asset/src/index.ts', '/docs/governance/#在接收方复核'),
];

export const resourceConnections: GraphConnection[] = [
  { from: 'workspace', to: 'version', label: '管理本机版本' },
  { from: 'dataset', to: 'version', label: '拥有多个数据版本' },
  { from: 'version', to: 'query', label: 'Query 引用指定版本' },
  { from: 'version', to: 'dashboard', label: 'Dashboard 固定输入' },
  { from: 'version', to: 'run', label: '授权时固定输入' },
  { from: 'revision', to: 'run', label: '授权具体修订' },
  { from: 'contract', to: 'run', label: '对候选执行质量检查' },
  { from: 'run', to: 'version', label: '批准后提交新版本' },
  { from: 'query', to: 'asset', label: '交付指定 Query 修订' },
  { from: 'run', to: 'asset', label: '交付运行和质量证据' },
  { from: 'asset', to: 'receiver', label: '导入并建立本地引用' },
];
