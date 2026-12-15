import { isDeepStrictEqual } from 'node:util';
import type { QueryInput, QueryResult } from '@data-governor/protocol';
import { retailReports } from '@data-governor/protocol/northstar';
import { validateProject } from '@data-governor/protocol/project';
import type { Analysis, Finding, ProjectDefinition } from '@data-governor/protocol/project';

function mismatch(saved: QueryResult, actual: QueryResult): string | undefined {
  if (!isDeepStrictEqual(saved.columns, actual.columns)) return '字段名称、类型或顺序发生变化';
  if (saved.rows.length !== actual.rows.length || saved.hasMore !== actual.hasMore) return '记录条数与固定输入不符';
  for (const [index, row] of actual.rows.entries()) {
    const column = row.findIndex((value, position) => !isDeepStrictEqual(value, saved.rows[index][position]));
    if (column !== -1) return `第 ${index + 1} 行 ${actual.columns[column].name} 与固定输入不符，预期 ${JSON.stringify(row[column]).slice(0, 100)}`;
  }
}

function checkRecipe({ kind }: Analysis, finding: Finding): string | undefined {
  if (kind === 'metric') {
    const { metric } = finding;
    if (metric && (metric.sql !== finding.sql || metric.binding !== finding.binding)) return '查询与原指标修订不一致';
    return;
  }
  const profile = kind === 'profile';
  const sql = profile ? 'SELECT count(*) AS records FROM data' : retailReports[kind];
  if (finding.sql !== sql || finding.parameters.length || finding.metric || finding.result.offset !== 0 ||
      finding.result.limit !== 1000 || (!profile && finding.binding !== 'orders') ||
      !isDeepStrictEqual(finding.inputs, profile ? [] : ['refunds'])) return '计算规则、输入或取数范围与内置分析不符';
}

export async function verifyEvidence(workspacePath: string, project: ProjectDefinition, previous: ProjectDefinition | undefined,
  query: (input: QueryInput) => Promise<QueryResult>, publishing: boolean) {
  const issues = validateProject(project, previous);
  if (issues.length) return issues;
  const verified = new Map<string, QueryResult>();
  for (const analysis of project.analyses) {
    const original = previous?.analyses.find(item => item.id === analysis.id);
    if (isDeepStrictEqual(analysis, original)) continue;
    for (const finding of analysis.findings) {
      const label = `${finding.title} (${finding.id})`;
      const recipe = checkRecipe(analysis, finding);
      if (recipe) {
        issues.push(`${label} · ${recipe}，请重新运行分析。`);
        continue;
      }
      // A preview may contain unapproved SQL from an external project file.
      if (!publishing && analysis.kind === 'metric') continue;
      const { binding, inputs, sql, parameters, result } = finding;
      const request = {
        workspacePath, ...analysis.bindings[binding], sql, parameters, limit: result.limit, offset: result.offset,
        inputs: inputs.map(alias => ({ alias, ...analysis.bindings[alias] })),
      };
      const key = JSON.stringify(request);
      const actual = verified.get(key) ?? await query(request);
      verified.set(key, actual);
      const problem = mismatch(result, actual);
      if (problem) issues.push(`${label} · ${problem}，请重新运行分析。`);
    }
  }
  return issues;
}
