import { lessons, stages } from '../../../packages/protocol/src/lessons.ts';
import { exercises, incidentSql } from '../../../packages/protocol/src/northstar.ts';
import { publicPages } from '../public-manifest.ts';

const chapters = publicPages.filter(page => page.chapter);

function chapterLink(chapter: number) {
  const page = chapters[chapter - 1];
  return page ? `[${page.title}](${page.route})` : '';
}

export function courseIndex() {
  return stages.map((stage, index) => {
    const links = chapters.slice(index * 4, index * 4 + 4).map(page => `- ${chapterLink(page.chapter!)}`);
    return `\n## ${stage}\n\n${links.join('\n')}\n`;
  }).join('');
}

export function chapterGuide(chapter: number, title: string) {
  const lesson = lessons[chapter - 1];
  const exercise = exercises.find(item => item.chapter === chapter);
  if (!exercise || !lesson.options[lesson.answer]) throw new Error(`Missing exercise or reference for ${title}`);
  const tables = [`主表 \`${exercise.table}\` 在 SQL 中绑定为 \`data\`。`];
  if (exercise.joins) tables.push(`关联输入为 ${exercise.joins.map(name => `\`${name}\``).join('、')}。`);
  if (exercise.output) tables.push(`候选输出为 \`${exercise.output}\`。`);
  const navigation = [chapterLink(chapter - 1), '[课程目录](/docs/learn/)', chapterLink(chapter + 1)];
  return [
    `# ${title}`, lesson.goal,
    '## 入门 · 业务判断', lesson.question, lesson.options.map(option => `- ${option}`).join('\n'),
    `**提示**　${lesson.hint}`,
    '## 进阶 · 口径与证据', lesson.rationale, `**常见错误**　${lesson.mistake}`,
    '## 专业 · 模型与 SQL', tables.join(''),
    chapter === 18 && `先登记原批次，保留失败报告。\n\n\`\`\`sql\n${incidentSql}\n\`\`\`\n\n再合入更正批次。`,
    `\`\`\`sql\n${exercise.sql}\n\`\`\``,
    exercise.contract && `### 质量规则\n\n\`\`\`json\n${JSON.stringify(exercise.contract, null, 2)}\n\`\`\``,
    lesson.python && `### 用 Python 验算示例\n\n\`\`\`python\n${lesson.python}\n\`\`\``,
    '## 参考解法与复盘', `**参考选择**　${lesson.options[lesson.answer]}`, lesson.reference,
    `**自评**　${lesson.review}`, navigation.filter(Boolean).join(' · '),
  ].filter(Boolean).join('\n\n');
}
