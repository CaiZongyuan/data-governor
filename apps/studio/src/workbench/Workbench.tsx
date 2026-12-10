import type { WorkbenchProps } from '../api.ts';
import { AssetsPage } from './AssetsPage.tsx';
import { PipelinesPage } from './PipelinesPage.tsx';
import { QueriesPage } from './QueriesPage.tsx';
import { RunsPage } from './RunsPage.tsx';
import './workbench.css';

const pages = { pipelines: PipelinesPage, runs: RunsPage, queries: QueriesPage, assets: AssetsPage };

export function Workbench(props: WorkbenchProps) {
  const Page = pages[props.view];
  const key = JSON.stringify([props.workspacePath, props.view, props.resourceId, props.versionId, props.revision]);
  return <div className="wb"><Page key={key} {...props} /></div>;
}
