import { sample } from '../../../examples/synthetic/fixture.ts';
import { Button } from '@data-governor/ui/button';
import { Card, CardContent, CardHeader, CardTitle, CardDescription } from '@data-governor/ui/card';
import { Icon } from '@data-governor/ui/icon';
import { Link, ViewTabs } from './parts.tsx';
import { StudioPreview } from './studio-preview.tsx';

const approvedRows = sample.rows.filter(([, label]) => label !== null);

function SampleTable({ rows, caption }: { rows: typeof sample.rows | typeof approvedRows; caption: string }) {
  return (
    <table className="dg-sample-table">
      <caption>{caption}</caption>
      <thead><tr><th scope="col">id <small>INTEGER</small></th><th scope="col">label <small>VARCHAR</small></th></tr></thead>
      <tbody>{rows.map(([id, label]) => (
        <tr key={id}><td>{id}</td><td>{label ?? <span className="dg-null">NULL</span>}</td></tr>
      ))}</tbody>
    </table>
  );
}

const demo = [
  { id: 'import', label: '导入数据', content: <>
    <div className="dg-demo-details">
      <h2>原始数据 · v1</h2>
      <p>导入本地 Parquet 后，数据目录保留版本。Profile 显示 <code>label</code> 有一个缺失值。</p>
      <p className="dg-status">{sample.rows.length} 行 · 1 个缺失值</p>
    </div>
    <SampleTable rows={sample.rows} caption="synthetic.parquet" />
  </> },
  { id: 'review', label: '检查并批准', content: <>
    <div className="dg-demo-details">
      <h2>通过质量检查的候选</h2>
      <p>Pipeline 删除缺失值。操作者检查 Contract 报告，批准后提交 v2。</p>
      <code className="dg-demo-code">{sample.transform}</code>
      <p className="dg-status" data-tone="good">{sample.contract[0].id} · 0 行失败</p>
    </div>
    <SampleTable rows={approvedRows} caption="候选输出" />
  </> },
  { id: 'verify', label: '交付并复核', content: <>
    <div className="dg-demo-details">
      <h2>接收方复跑得到同样结果</h2>
      <p>从 v2 保存 Query 并批准导出。接收方导入 Asset，在自己的 Workspace 复跑查询并检查报告。</p>
      <code className="dg-demo-code">{sample.query}</code>
      <p className="dg-status" data-tone="good">复核通过 · {approvedRows.length} 行</p>
    </div>
    <SampleTable rows={approvedRows} caption="接收方结果" />
  </> },
] as const;

export function Landing() {
  return (
    <main className="dg-landing dg-site">
      <div className="dg-wrap">
        <section className="dg-hero">
          <h1>在本地治理数据，<br />交付可复核的结果</h1>
          <p>Data Governor 把数据目录、SQL、质量检查、人工审批和交付放进同一个 Workspace。接收方拿到固定数据、查询与证据，可以独立重跑。</p>
          <div className="dg-actions">
            <Button size="lg" render={<Link to="/docs/studio/" />}>Windows 快速上手 <Icon name="arrow-right" data-icon="inline-end" /></Button>
            <Button size="lg" variant="outline" render={<Link to="/docs/" />}>探索系统设计 <Icon name="workflow" data-icon="inline-end" /></Button>
          </div>
        </section>
        <StudioPreview />

        <section className="landing-section" id="workflow">
          <div className="landing-section-heading"><h2>看一份数据如何走到交付</h2><p>从含缺失值的 Parquet 开始，检查候选、批准版本，再在接收方复跑。</p></div>
          <div className="dg-demo" aria-label="合成数据演示">
          <ViewTabs label="合成交付步骤" initial="import" items={demo.map((step) => ({
            ...step, content: <div className="dg-demo-panel">{step.content}</div>,
          }))} />
          <div className="dg-demo-footer"><Link to="/docs/governance/">在 Studio 跑一遍 <span aria-hidden="true">→</span></Link></div>
          </div>
        </section>

        <section className="landing-section" id="capabilities">
          <div className="landing-section-heading"><h2>用固定版本把工作接起来</h2><p>数据接入、分析和执行各自保留可以核对的输入与结果。</p></div>
          <div className="landing-cards">
            <Card><CardHeader><Icon name="database" /><CardTitle>从文件或只读来源建立目录</CardTitle><CardDescription>导入本地 Parquet、HTTP Parquet 或只读 PostgreSQL。私有 S3 可按对象版本固定引用。</CardDescription></CardHeader><CardContent><Link to="/docs/remote-sources/">HTTP 和 PostgreSQL →</Link><Link to="/docs/s3/">私有 S3 →</Link></CardContent></Card>
            <Card><CardHeader><Icon name="workflow" /><CardTitle>执行逻辑与审批分别记录</CardTitle><CardDescription>登记 SQL 或经操作者准备的 Python 脚本，按修订运行。质量证据和批准记录随版本保留。</CardDescription></CardHeader><CardContent><Link to="/docs/workflow/">治理与审批 →</Link><Link to="/docs/python/">Python 执行器 →</Link></CardContent></Card>
            <Card><CardHeader><Icon name="chart-bar" /><CardTitle>用同一版本查询、可视化和交付</CardTitle><CardDescription>Query 和 Dashboard 都绑定 Dataset Version。Asset 补齐质量报告、来源和再分发许可。</CardDescription></CardHeader><CardContent><Link to="/docs/dashboard/">Dashboard →</Link><Link to="/docs/domain/">资源血缘 →</Link></CardContent></Card>
          </div>
        </section>

        <section className="landing-section split-section" id="agent">
          <div className="landing-section-heading"><h2>在 Agent 中读取，在 Studio 中批准</h2><p>Agent 拿到明确的 Workspace 和版本引用。操作者在工作台审阅候选、决定何时发布，并可把反馈交给绑定的 Pi 会话。</p><Link to="/docs/agent/">为 Agent 签发凭据 →</Link></div>
          <dl className="integration-list">
            <div><dt><Icon name="terminal" /> CLI / open-data Skill</dt><dd>列目录、查询固定版本、登记 Pipeline 草稿和收取已批准的 Asset。 <Link to="/docs/cli/">命令参考 →</Link></dd></div>
            <div><dt><Icon name="code" /> stdio MCP</dt><dd>给 MCP 客户端提供作用域明确的数据读取和固定版本深链。 <Link to="/docs/mcp/">MCP 接入 →</Link></dd></div>
            <div><dt><Icon name="history" /> Pi</dt><dd>在同一个 Workspace 查询并读取绑定会话的反馈。 <Link to="/docs/pi/">Pi 扩展 →</Link></dd></div>
          </dl>
        </section>

        <section className="landing-section split-section" id="developers">
          <div className="landing-section-heading"><h2>从一条请求读懂代码</h2><p>选择 Daemon、Core 或一个数据对象，追踪直接关系和实现。也可以沿一次实际的运行比较批准、失败和版本冲突。</p><Button render={<Link to="/docs/" />}>打开系统地图 <Icon name="arrow-right" data-icon="inline-end" /></Button></div>
          <div className="landing-architecture" aria-label="运行结构">
            <div><Icon name="layout-grid" />Studio · CLI · MCP · Pi</div><span aria-hidden="true">↓</span>
            <div><Icon name="workflow" />本地 Daemon · Workspace 权限</div><span aria-hidden="true">↓</span>
            <div><Icon name="database" />Core · SQLite · DuckDB · 数据文件</div>
          </div>
        </section>

        <section className="landing-section split-section" id="start">
          <div className="landing-section-heading"><h2>在本机跑一次完整流程</h2><p>在 Windows 的仓库检出目录使用 Node.js 24 和 pnpm。启动 Studio 后导入合成样本，按指南完成审核与交付。</p><Link to="/docs/studio/">启动 Studio →</Link><Link to="/docs/cli-start/">CLI 快速上手 →</Link></div>
          <pre className="landing-terminal"><code>{'pnpm install --frozen-lockfile\npnpm studio\n\n# 在另一个 PowerShell 窗口生成样本\nnode examples/synthetic/create-parquet.ts'}</code></pre>
        </section>
        <footer className="dg-footer">
          <span className="dg-brand"><Icon name="database" />Data Governor</span>
          <nav aria-label="页尾导航"><Link to="/docs/">开发者文档</Link><Link to="/docs/agent/">Agent 接入</Link><Link to="/docs/windows-desktop/">Windows Desktop</Link></nav>
        </footer>
      </div>
    </main>
  );
}
