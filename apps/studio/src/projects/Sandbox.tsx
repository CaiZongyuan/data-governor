import { useEffect, useRef, useState } from 'react';
import { projectRoutes } from '@data-governor/protocol/project';
import { EvidenceTable, fieldName, type ViewExtension } from '@data-governor/view-sdk';
import { request } from '@/api';
import { ErrorNotice } from '@/components/studio-ui';
import { Button } from '@/components/ui/button';

type ExtensionProps = Parameters<ViewExtension['render']>[0];

function Sandbox(props: ExtensionProps) {
  const [document, setDocument] = useState<string>();
  const [error, setError] = useState<unknown>();
  const [ready, setReady] = useState(false);
  const port = useRef<MessagePort>(null);
  useEffect(() => {
    if (!document) return;
    const timeout = ready ? undefined : window.setTimeout(() => {
      setError(new Error('扩展加载超时，已切回静态证据。'));
      setDocument(undefined);
    }, 8000);
    return () => window.clearTimeout(timeout);
  }, [document, ready]);
  useEffect(() => () => { port.current?.close(); port.current = null; }, [document]);
  async function start() {
    setError(undefined);
    setReady(false);
    try {
      const { html } = await request<{ html: string }>(projectRoutes.compile, { source: props.block.text });
      setDocument(html);
    } catch (cause) { setError(cause); }
  }
  return <>
    <ErrorNotice error={error} />
    {document ? <>
      <iframe title={props.block.title} sandbox="allow-scripts" srcDoc={document} referrerPolicy="no-referrer" onLoad={event => {
        if (port.current) {
          setError(new Error('扩展发生跳转，已停止数据传输。'));
          setDocument(undefined);
          return;
        }
        const channel = new MessageChannel();
        port.current = channel.port1;
        channel.port1.onmessage = message => {
          if (message.data?.type === 'ready') setReady(true);
          if (message.data?.type === 'error') {
            setError(new Error('扩展运行失败，已切回静态证据。'));
            setDocument(undefined);
          }
        };
        event.currentTarget.contentWindow?.postMessage({ type: 'init' }, '*', [channel.port2]);
        channel.port1.postMessage({ rows: props.rows });
      }} />
      <Button variant="outline" onClick={() => setDocument(undefined)}>停止扩展</Button>
    </> : <Button variant="outline" onClick={start}>启用隔离扩展并传入 {props.rows.length} 行数据</Button>}
    <details open={!document}><summary>静态证据</summary><EvidenceTable {...props} /></details>
  </>;
}

function Completeness(props: ExtensionProps) {
  const { rows, finding } = props;
  const percentage = new Intl.NumberFormat('zh-CN', { style: 'percent', maximumFractionDigits: 2 });
  return <>
    <p>已核对 {rows.length} 行 · {finding.result.columns.length} 列</p>
    <div className="dg-table" role="region" tabIndex={0} aria-label="字段完整度">
      <table>
        <thead><tr><th>字段</th><th>空值</th><th>完整度</th></tr></thead>
        <tbody>{finding.result.columns.map(({ name }, index) => {
          const missing = rows.filter(row => row[index] == null).length;
          return <tr key={name}>
            <td>{fieldName(name)}</td><td>{missing}</td><td>{percentage.format((rows.length - missing) / rows.length)}</td>
          </tr>;
        })}</tbody>
      </table>
    </div>
    <details><summary>核对静态证据</summary><EvidenceTable {...props} /></details>
  </>;
}

export const extensions: ViewExtension[] = [
  { id: 'field-completeness', name: '字段完整度', version: 1, render: Completeness },
  {
    id: 'sandbox-tsx', name: '隔离 React 视图', version: 1,
    render: props => <Sandbox key={`${props.block.id}:${props.block.text}`} {...props} />,
  },
];
