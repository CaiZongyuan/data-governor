import { useState } from 'react';
import type { ReactNode } from 'react';
import { Badge } from '@data-governor/ui/badge';
import { Button } from '@data-governor/ui/button';
import { Icon } from '@data-governor/ui/icon';
import type { IconName } from '@data-governor/ui/icon';
import { architecturePaths, components, roles, workflows } from './design.ts';
import { GraphExplorer } from './explorer.tsx';
import { resourceConnections, resourceNodes, systemConnections, systemNodes } from './graph-model.ts';
import { Link, Source, ViewTabs } from './parts.tsx';
import { StudioPreview } from './studio-preview.tsx';

const visualPages = [
  { id: 'home', label: '系统地图', route: '/docs/', icon: 'layout-grid' },
  { id: 'product', label: '产品设计', route: '/docs/product/', icon: 'database' },
  { id: 'architecture', label: '请求路径', route: '/docs/architecture/', icon: 'code' },
  { id: 'workflow', label: '治理与审批', route: '/docs/workflow/', icon: 'workflow' },
  { id: 'domain', label: '资源与血缘', route: '/docs/domain/', icon: 'package' },
] as const satisfies readonly { id: string; label: string; route: string; icon: IconName }[];

function PortalPage({ page, title, intro, children }: {
  page: typeof visualPages[number]['id']; title: string; intro: string; children: ReactNode;
}) {
  return <main className="dg-site portal-page">
    <aside className="portal-rail">
      <nav aria-label="可视化文档" className="portal-nav">
        <span className="rail-heading">设计文档</span>
        {visualPages.map(({ id, label, route, icon }) => <Link to={route} key={id} aria-current={page === id ? 'page' : undefined}><Icon name={icon} />{label}</Link>)}
      </nav>
      <nav aria-label="使用与参考" className="portal-nav">
        <span className="rail-heading">使用与参考</span>
        <Link to="/docs/studio/"><Icon name="folder-open" />快速上手</Link>
        <Link to="/docs/learn/"><Icon name="play" />北辰零售实训</Link>
        <Link to="/docs/cli-start/"><Icon name="code" />用 CLI 查询</Link>
        <Link to="/docs/governance/"><Icon name="workflow" />治理与复核</Link>
        <Link to="/docs/dashboard/"><Icon name="chart-bar" />Dashboard</Link>
        <Link to="/docs/agent/"><Icon name="terminal" />Agent 接入</Link>
        <Link to="/docs/cli/"><Icon name="code" />CLI 参考</Link>
        <Link to="/docs/glossary/"><Icon name="search" />术语表</Link>
      </nav>
    </aside>
    <div className="portal-content">
      <div className="portal-heading"><p><Link to="/docs/">开发者文档</Link> <Icon name="chevron-right" /> {visualPages.find(({ id }) => id === page)?.label}</p><h1>{title}</h1><div>{intro}</div></div>
      {children}
    </div>
  </main>;
}

function SystemGraph({ sourceRoot }: { sourceRoot: string }) {
  return <GraphExplorer label="本地系统拓扑" nodes={systemNodes} connections={systemConnections} initial="daemon" sourceRoot={sourceRoot} />;
}

function DomainGraph({ sourceRoot }: { sourceRoot: string }) {
  return <GraphExplorer label="资源关系图" nodes={resourceNodes} connections={resourceConnections} initial="version" sourceRoot={sourceRoot} />;
}

export function DocsHome({ sourceRoot }: { sourceRoot: string }) {
  return <PortalPage page="home" title="Data Governor 文档" intro="从本地数据开始，或将已有的工作区接入你的 Agent。">
    <nav className="guide-links" aria-label="开始使用">
      <Link to="/docs/studio/"><Icon name="folder-open" /><strong>启动 Studio</strong><span>导入第一个数据集</span><Icon name="arrow-right" /></Link>
      <Link to="/docs/agent/"><Icon name="terminal" /><strong>接入 Agent</strong><span>授权 Codex 或 Pi</span><Icon name="arrow-right" /></Link>
      <Link to="/docs/learn/"><Icon name="play" /><strong>北辰零售实训</strong><span>用 20 章案例学治理</span><Icon name="arrow-right" /></Link>
    </nav>
    <h2 className="map-title">系统地图</h2>
    <ViewTabs label="开发者探索视图" initial="system" items={[
      { id: 'system', label: '系统架构', content: <SystemGraph sourceRoot={sourceRoot} /> },
      { id: 'resources', label: '资源血缘', content: <DomainGraph sourceRoot={sourceRoot} /> },
      { id: 'governance', label: '审批时间线', content: <WorkflowExplorer sourceRoot={sourceRoot} /> },
    ]} />
    <section className="portal-section">
      <h2>从一个问题继续</h2>
      <div className="question-grid">
        <Link to="/docs/architecture/"><Icon name="code" /><strong>一条 CLI 查询会经过哪些模块？</strong><span>从命令、Client SDK、Daemon 到 DuckDB。</span></Link>
        <Link to="/docs/workflow/"><Icon name="history" /><strong>候选通过检查后，为什么目录还没有新版本？</strong><span>查看审批和版本冲突分别发生在哪一步。</span></Link>
        <Link to="/docs/domain/"><Icon name="package" /><strong>接收方怎样重跑交付里的 Query？</strong><span>追溯来源版本、查询修订、质量规则和本地引用。</span></Link>
        <Link to="/docs/product/"><Icon name="layout-grid" /><strong>操作者与 Agent 分别能做什么？</strong><span>沿 Studio 界面理解各角色可以看到的结果。</span></Link>
      </div>
    </section>
  </PortalPage>;
}

export function Product() {
  return <PortalPage page="product" title="产品设计" intro="围绕同一份固定数据，分析师、操作者、Agent 和接收方各自有不同的任务和操作入口。">
    <section className="portal-section portal-first"><h2>Studio 的实际操作界面</h2><StudioPreview /></section>
    <section className="portal-section">
      <h2>按角色查看工作路径</h2>
      <ViewTabs label="产品角色" initial="analyst" items={roles.map((role) => ({ id: role.id, label: role.label, content:
        <div className="portal-panel"><p>{role.intent}</p>
          <ol className="role-path" aria-label={`${role.label}工作路径`}>{role.tasks.map(([task, surface, evidence]) => <li key={task}>
            <strong>{task}</strong><dl><div><dt>入口</dt><dd>{surface}</dd></div><div><dt>结果</dt><dd>{evidence}</dd></div></dl>
          </li>)}</ol>
          <Link to={role.route}>{role.next} →</Link>
        </div>,
      }))} />
    </section>
  </PortalPage>;
}

function RequestPath({ path, sourceRoot }: { path: typeof architecturePaths[number]; sourceRoot: string }) {
  const [active, select] = useState<keyof typeof components>(path.steps[0]);
  const current = components[active];
  return <div className="portal-panel">
    <ol className="request-path" aria-label="请求经过的模块">{path.steps.map((id) => <li key={id}>
      <Button variant="outline" aria-pressed={id === active} onClick={() => select(id)}>{components[id].name}</Button>
    </li>)}</ol>
    <div className="request-detail" aria-live="polite"><Badge variant="secondary">{current.name}</Badge><p>{current.note}</p><Source root={sourceRoot} path={current.path} /></div>
    <p>{path.boundary}</p><Link to={path.reading}>{path.readingLabel} →</Link>
  </div>;
}

export function Architecture({ sourceRoot }: { sourceRoot: string }) {
  return <PortalPage page="architecture" title="系统架构与请求路径" intro="先从全局拓扑定位模块，再换到一个实际请求，查看每一站接收什么、跨越哪条边界。">
    <SystemGraph sourceRoot={sourceRoot} />
    <section className="portal-section">
      <h2>跟踪具体请求</h2>
      <ViewTabs label="架构请求路径" initial="studio" items={architecturePaths.map((path) => ({ id: path.id, label: path.label, content: <RequestPath path={path} sourceRoot={sourceRoot} /> }))} />
    </section>
  </PortalPage>;
}

const lanes = { operator: '操作者', system: 'Daemon / Core', receiver: '接收方' } as const;

function WorkflowPath({ workflow, sourceRoot }: { workflow: typeof workflows[number]; sourceRoot: string }) {
  const [index, select] = useState(0);
  const selected = workflow.steps[index];
  return <div className="workflow-grid">
    <div className="workflow-lanes">
      <div className="lane-labels" aria-hidden="true">{Object.values(lanes).map((lane) => <span key={lane}>{lane}</span>)}</div>
      <ol className="lane-track" aria-label="按时间排列的步骤">{workflow.steps.map((step, position) => <li key={step.name} data-lane={step.lane}>
        <Button variant="outline" className="lane-step" aria-pressed={position === index} onClick={() => select(position)}>
          <span><small>{lanes[step.lane]}</small><strong>{step.name}</strong>{'code' in step && <code>{step.code}</code>}</span>
        </Button>
      </li>)}</ol>
    </div>
    <aside className="workflow-inspector" aria-live="polite">
      <Badge variant="secondary">{lanes[selected.lane]}</Badge><h3>{selected.name}</h3><p>{selected.detail}</p>
      {'code' in selected && <p><code>{selected.code}</code></p>}
      <div className="workflow-nav"><Button size="sm" variant="outline" disabled={index === 0} onClick={() => select(index - 1)}>上一步</Button>
        <Button size="sm" variant="outline" disabled={index === workflow.steps.length - 1} onClick={() => select(index + 1)}>下一步</Button></div>
      <Link to={workflow.decision}>阅读审批决策 →</Link><Source root={sourceRoot} path="packages/core/src/runs.ts" />
    </aside>
  </div>;
}

function WorkflowExplorer({ sourceRoot }: { sourceRoot: string }) {
  return <ViewTabs label="Run 结果" initial="success" items={workflows.map((workflow) => ({ id: workflow.id, label: workflow.label, content: <WorkflowPath workflow={workflow} sourceRoot={sourceRoot} /> }))} />;
}

export function Workflow({ sourceRoot }: { sourceRoot: string }) {
  return <PortalPage page="workflow" title="治理与审批" intro="沿时间线查看转换、独立校验和人工批准。切换执行结果，比较三个分支留下的证据和可见版本。">
    <WorkflowExplorer sourceRoot={sourceRoot} />
    <section className="portal-section">
      <h2>三种结果如何影响目录</h2>
      <table className="portal-table"><thead><tr><th scope="col">结果</th><th scope="col">保存的证据</th><th scope="col">可查询版本</th></tr></thead><tbody>
        <tr><th scope="row">审批成功</th><td>通过的规则报告、批准人和提交结果</td><td>出现新的 Dataset Version</td></tr>
        <tr><th scope="row">质量检查失败</th><td>失败的检查项与计数</td><td>已有数据版本</td></tr>
        <tr><th scope="row">目标版本冲突</th><td>候选、规则报告和冲突记录</td><td>此前成功提交的数据版本</td></tr>
      </tbody></table>
      <Link to="/docs/governance/">在 Studio 复现治理和交付 →</Link>
    </section>
  </PortalPage>;
}

export function Domain({ sourceRoot }: { sourceRoot: string }) {
  return <PortalPage page="domain" title="资源关系与交付血缘" intro="从数据版本向外追踪定义、执行、质量规则和交付物。选择节点后可以沿直接关系逐步走到接收方。">
    <DomainGraph sourceRoot={sourceRoot} />
    <section className="portal-section">
      <h2>跟踪交付中使用的标识</h2>
      <ol className="role-path"><li><strong>生产方固定版本</strong><p>Query 引用生产方 Dataset Version，并保留 SQL 与参数。</p></li><li><strong>Asset 包身份</strong><p>包携带内容指纹、Query 修订和质量证据，可在另一个 Workspace 导入。</p></li><li><strong>接收方本地引用</strong><p>导入保留来源身份，并让本地 Query 绑定已验证的数据版本。</p></li></ol>
      <Link to="/docs/decisions/asset-identity/">阅读导入身份的设计决策 →</Link>
    </section>
  </PortalPage>;
}
