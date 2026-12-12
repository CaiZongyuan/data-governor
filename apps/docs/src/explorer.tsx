import { useEffect, useState } from 'react';
import { Background, Handle, MarkerType, Position, ReactFlow, ReactFlowProvider, useReactFlow, useViewportStore } from '@xyflow/react';
import type { Edge, Node, NodeProps } from '@xyflow/react';
import { Button } from '@data-governor/ui/button';
import { Badge } from '@data-governor/ui/badge';
import { Icon } from '@data-governor/ui/icon';
import { Link, Source } from './parts.tsx';
import type { GraphConnection, GraphNode } from './graph-model.ts';

type DiagramNode = Node<{ model: GraphNode; active: boolean; related: boolean; onSelect(id: string): void }, 'resource'>;

function DiagramModule({ data }: NodeProps<DiagramNode>) {
  return <>
    <Handle type="target" position={Position.Top} isConnectable={false} />
    <Button variant="outline" className="map-node nodrag nopan" aria-pressed={data.active} data-related={data.related || undefined}
      onClick={() => data.onSelect(data.model.id)}>
      <span>{data.model.label}</span><small>{data.model.subtitle}</small>
    </Button>
    <Handle type="source" position={Position.Bottom} isConnectable={false} />
  </>;
}

const nodeTypes = { resource: DiagramModule };
const mapPadding = '28px';

function MapControls() {
  const { fitView, zoomIn, zoomOut } = useReactFlow();
  const width = useViewportStore(state => state.width);
  const height = useViewportStore(state => state.height);
  useEffect(() => {
    if (width && height) void fitView({ padding: mapPadding });
  }, [width, height, fitView]);
  return <div className="map-controls" aria-label="图谱缩放">
    <Button variant="outline" size="icon" aria-label="放大图谱" onClick={() => void zoomIn()}><Icon name="plus" /></Button>
    <Button variant="outline" size="icon" aria-label="缩小图谱" onClick={() => void zoomOut()}>−</Button>
    <Button variant="outline" size="sm" onClick={() => void fitView({ padding: mapPadding, duration: 200 })}>适应画布</Button>
  </div>;
}

export function GraphExplorer({ label, nodes, connections, initial, sourceRoot }: {
  label: string; nodes: GraphNode[]; connections: GraphConnection[]; initial: string; sourceRoot: string;
}) {
  const [selection, select] = useState(initial);
  const active = nodes.find(({ id }) => id === selection) ?? nodes[0];
  const relations = connections.filter(({ from, to }) => from === active.id || to === active.id);
  const related = new Set(relations.flatMap(({ from, to }) => [from, to]));
  const graphNodes: DiagramNode[] = nodes.map((model) => ({
    id: model.id, position: model.position, type: 'resource', width: 168, height: 58,
    data: { model, active: model.id === active.id, related: related.has(model.id), onSelect: select },
    draggable: false, selectable: false, focusable: false,
    handles: [
      { type: 'target', position: Position.Top, x: 84, y: 0, width: 1, height: 1 },
      { type: 'source', position: Position.Bottom, x: 84, y: 58, width: 1, height: 1 },
    ],
  }));
  const graphEdges: Edge[] = connections.map(({ from, to, label: edgeLabel }) => {
    const highlighted = from === active.id || to === active.id;
    const color = highlighted ? 'var(--accent)' : 'var(--map-edge)';
    return {
      id: `${from}-${to}`, source: from, target: to, type: 'smoothstep', ariaLabel: edgeLabel,
      style: { stroke: color, strokeWidth: highlighted ? 2.25 : 1.35 },
      markerEnd: { type: MarkerType.ArrowClosed, color, width: 15, height: 15 },
      focusable: false, selectable: false,
    };
  });

  return <div className="graph-explorer" aria-label={label}>
    <div className="graph-main">
      <ReactFlowProvider>
        <div className="graph-bar"><span><Icon name="workflow" />{label}</span><MapControls /></div>
        <div className="graph-canvas">
          <ReactFlow<DiagramNode, Edge> nodes={graphNodes} edges={graphEdges} nodeTypes={nodeTypes} fitView fitViewOptions={{ padding: mapPadding }}
            width={800} height={540} minZoom={.25} maxZoom={2} zoomOnScroll={false} preventScrolling={false} nodesConnectable={false}
            proOptions={{ hideAttribution: true }}>
            <Background color="var(--map-dot)" bgColor="var(--sidebar)" gap={20} size={1.25} />
          </ReactFlow>
        </div>
      </ReactFlowProvider>
      <details className="graph-index">
        <summary>节点列表</summary>
        <div>{nodes.map((node) => <Button key={node.id} variant="outline" size="sm" aria-pressed={active.id === node.id} onClick={() => select(node.id)}>{node.label}</Button>)}</div>
      </details>
    </div>
    <aside className="graph-inspector" aria-label="节点详情">
      <div className="graph-bar">节点详情</div>
      <div className="graph-inspector-body" aria-live="polite">
        <Badge variant="secondary">{active.layer}</Badge>
        <h3>{active.label}</h3>
        <p>{active.summary}</p>
        <p>{active.responsibility}</p>
        <h4>直接关系</h4>
        <ul className="graph-relations">{relations.map(({ from, to, label: relation }) => {
          const outgoing = from === active.id;
          const other = nodes.find(({ id }) => id === (outgoing ? to : from));
          if (!other) return null;
          return <li key={`${from}-${to}`}>
            <Button variant="ghost" size="sm" onClick={() => select(other.id)}>
              <span aria-hidden="true">{outgoing ? '→' : '←'}</span>{other.label}
            </Button>
            <span>{relation}</span>
          </li>;
        })}</ul>
        <div className="graph-source"><Source root={sourceRoot} path={active.path} /><Link to={active.route}>阅读相关设计 <Icon name="arrow-right" /></Link></div>
      </div>
    </aside>
  </div>;
}
