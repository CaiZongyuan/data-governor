import { withBase } from '@rspress/core/runtime';
import { Badge } from '@data-governor/ui/badge';
import { Icon } from '@data-governor/ui/icon';
import { Link, ViewTabs } from './parts.tsx';

const screens = [
  { id: 'dataset', label: '数据目录', icon: 'database', title: '查看固定版本和质量概况',
    text: '数据目录将版本、列、Profile 和血缘放在一起。导入样本的 v1 有三行，label 有一个缺失值。',
    alt: 'Studio 数据目录中的 synthetic v1，Profile 显示三行以及 label 列的缺失值。', route: '/docs/studio/#导入样本' },
  { id: 'run', label: '运行与审批', icon: 'history', title: '根据质量报告批准候选',
    text: '运行记录保留 Pipeline 修订、输入和目标版本。操作者查看规则结果，再决定是否把候选提交到目录。',
    alt: 'Studio 运行记录，清理缺失标签的 Run 已完成校验并等待人工批准。', route: '/docs/workflow/' },
  { id: 'dashboard', label: 'Dashboard', icon: 'chart-bar', title: '让分析始终引用同一个版本',
    text: '柱状图、明细表和筛选共同使用 v2。再次打开保存的修订，可以继续在原数据版本上分析。',
    alt: 'Studio Dashboard，synthetic v2 的标签柱状图和两行明细，右侧是配置检查器。', route: '/docs/dashboard/' },
  { id: 'asset', label: 'Asset 复核', icon: 'package', title: '在接收方独立复跑',
    text: '接收方在自己的 Workspace 导入交付包，运行包内 Query，并使用同一份 Contract 复查数据。',
    alt: 'Studio 接收工作区的独立复核，显示通过的质量检查和交付查询结果。', route: '/docs/governance/#在接收方复核' },
] as const;

export function StudioPreview() {
  return <section className="studio-preview" aria-label="实际 Studio 界面">
    <div className="studio-preview-bar"><span><Icon name="database" /> Studio</span><Badge variant="outline">合成 Workspace</Badge></div>
    <ViewTabs label="Studio 界面示例" initial="dataset" items={screens.map((screen) => ({
      id: screen.id, label: screen.label, content: <figure className="studio-figure">
        <a href={withBase(`/studio/${screen.id}.webp`)} aria-label={`查看原尺寸截图：${screen.label}`}>
          <img src={withBase(`/studio/${screen.id}.webp`)} alt={screen.alt} width={1360} height={760} loading={screen.id === 'dataset' ? 'eager' : 'lazy'} />
        </a>
        <figcaption><Icon name={screen.icon} /><div><strong>{screen.title}</strong><p>{screen.text}</p></div><Link to={screen.route}>查看操作 <Icon name="arrow-right" /></Link></figcaption>
      </figure>,
    }))} />
  </section>;
}
