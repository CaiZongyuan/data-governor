import { sample } from '../../../examples/synthetic/fixture.ts';
import { Button } from '@data-governor/ui/button';
import { Card, CardContent, CardHeader, CardTitle, CardDescription } from '@data-governor/ui/card';
import { Icon } from '@data-governor/ui/icon';
import { Link, ViewTabs } from './parts.tsx';
import { StudioPreview } from './studio-preview.tsx';
import { DataField } from './data-field.tsx';
import { useState } from 'react';
import { RiskGrid } from '../../studio/src/lab/RiskGrid.tsx';
import { planRestock, trainDemand } from '../../../packages/protocol/src/replenishment.ts';

// Standard seed 202603, Central / Tea. The public preview needs only daily totals.
const sold = [296,273,304,335,328,145,138,698,125,327,278,292,300,246,287,279,316,305,299,306,259,306,281,288,272,285,279,278,278,285,295];
const stock = [84,47,8,12,33,38,48,15,57,74,45,21,82,32,13,50,24,5,73,56,47,67,88,4,51,20,64,49,69,30,65];
const model = trainDemand(sold.map((units, i) => ({ day: `2026-03-${String(i + 1).padStart(2, '0')}`, sold: units, stock: stock[i] })));

function RestockPreview() {
  const [settings, setSettings] = useState({ budget: 20000, unitCost: 10, shortageCost: 8, surplusCost: 2, uplift: 20, quantity: 1800 });
  const { recommended } = planRestock(model, settings);
  return <section className="restock-preview" id="simulation">
    <div className="landing-section-heading">
      <small>北辰零售　/　中央店茶叶 · 模拟数据</small>
      <h2>需求涨两成，<br />两万元够备货吗？</h2>
      <p>点选右侧的预算和需求变化，查看 19 个情景里有多少次会缺货。每个方案都按缺货和积压的平均损失重新优化。</p>
      <Link to="/docs/projects/#restock">到 Studio 训练模型、调整成本 →</Link>
    </div>
    <div className="restock-live">
      <div className="restock-kpis" aria-live="polite">
        <div>建议补货<strong>{recommended.quantity.toLocaleString('zh-CN')} 件</strong></div>
        <div>采购支出<strong>¥{recommended.spend.toLocaleString('zh-CN')}</strong></div>
        <div>缺货情景<strong data-alert={recommended.risk > .5}>{Math.round(recommended.risk * model.scenarios.length)} / {model.scenarios.length}</strong></div>
      </div>
      <RiskGrid model={model} settings={settings} change={change => setSettings({ ...settings, ...change })} />
    </div>
  </section>;
}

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
      <section className="dg-hero">
          <DataField />
          <h1>Data Governor</h1>
          <p>和 Agent 一起，在本机分析数据、训练模型、推演决策。<br />从原始记录到推荐方案，每一步都能回看。</p>
          <div className="dg-actions">
            <Button size="lg" render={<Link to="/docs/studio/" />}>开始使用 <Icon name="arrow-right" data-icon="inline-end" /></Button>
            <Button size="lg" variant="outline" render={<Link to="/docs/agent/" />}><Icon name="terminal" data-icon="inline-start" />接入 Agent</Button>
          </div>
      </section>
      <div className="dg-wrap">
        <RestockPreview />
        <StudioPreview />

        <section className="landing-section split-section">
          <div className="landing-section-heading"><h2>月报差了 124 万，钱去哪了？</h2>
            <p>在对账项目里选中退款，追问“只算到三月底呢？”。用 788 笔跨月退款复核净额变化，或从第一章开始独立调查。</p>
            <div className="dg-actions">
              <Button render={<Link to="/docs/projects/" />}>打开项目指南 <Icon name="arrow-right" /></Button>
              <Button variant="outline" render={<Link to="/docs/learn/" />}>进入 20 章实训</Button>
            </div>
          </div>
          <dl className="integration-list">
            <div><dt>销售月报 · 订单上报</dt><dd>¥12,800,000.00</dd></div>
            <div><dt>财务月报 · 净销售额</dt><dd>¥11,560,000.00</dd></div>
          </dl>
        </section>

        <section className="landing-section" id="workflow">
          <div className="landing-section-heading"><h2>三行数据，一次完整交付</h2><p>追踪一个缺失值，看看接收方最终拿到哪两行数据。</p></div>
          <div className="dg-demo" aria-label="合成数据演示">
          <ViewTabs label="合成交付步骤" initial="import" items={demo.map((step) => ({
            ...step, content: <div className="dg-demo-panel">{step.content}</div>,
          }))} />
          <div className="dg-demo-footer"><Link to="/docs/governance/">在 Studio 跑一遍 <span aria-hidden="true">→</span></Link></div>
          </div>
        </section>

        <section className="landing-section" id="capabilities">
          <div className="landing-section-heading"><h2>从数据源到分析结果</h2></div>
          <div className="landing-cards">
            <Card><CardHeader><Icon name="database" /><CardTitle>从文件或只读来源建立目录</CardTitle><CardDescription>导入本地 Parquet、HTTP Parquet 或只读 PostgreSQL。私有 S3 可按对象版本固定引用。</CardDescription></CardHeader><CardContent><Link to="/docs/remote-sources/">HTTP 和 PostgreSQL →</Link><Link to="/docs/s3/">私有 S3 →</Link></CardContent></Card>
            <Card><CardHeader><Icon name="workflow" /><CardTitle>执行逻辑与审批分别记录</CardTitle><CardDescription>登记 SQL 或经操作者准备的 Python 脚本，按修订运行。质量证据和批准记录随版本保留。</CardDescription></CardHeader><CardContent><Link to="/docs/workflow/">治理与审批 →</Link><Link to="/docs/python/">Python 执行器 →</Link></CardContent></Card>
            <Card><CardHeader><Icon name="chart-bar" /><CardTitle>用同一版本查询、可视化和交付</CardTitle><CardDescription>Query 和 Dashboard 都绑定 Dataset Version。Asset 补齐质量报告、来源和再分发许可。</CardDescription></CardHeader><CardContent><Link to="/docs/dashboard/">Dashboard →</Link><Link to="/docs/domain/">资源血缘 →</Link></CardContent></Card>
          </div>
        </section>

        <section className="landing-section split-section" id="agent">
          <div className="landing-section-heading"><h2>让 Agent 起草，由你批准</h2><p>授权 Agent 查询指定版本、起草治理流程。在 Studio 检查质量报告，决定何时提交。</p><Link to="/docs/agent/">为 Agent 签发凭据 →</Link></div>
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
