import { useCallback, useEffect, useRef, useState } from 'react';
import type { DatasetVersion, Workspace } from '@data-governor/protocol';
import type { WorkspaceContents } from '@data-governor/protocol/studio';
import { request, studioRoutes } from '@/api';

const recentKey = 'data-governor.studio.recent-workspaces';

export function workspaceName(path: string) {
  return path.split(/[\\/]+/).filter(Boolean).at(-1) ?? path;
}

export function recentWorkspaces(): Workspace[] {
  try {
    const saved: unknown = JSON.parse(localStorage.getItem(recentKey) ?? '[]');
    return Array.isArray(saved) ? saved.filter(item => typeof item?.id === 'string' && typeof item?.path === 'string') : [];
  } catch {
    return [];
  }
}

export function rememberWorkspace(workspace: Workspace) {
  const recent = [workspace, ...recentWorkspaces().filter(item => item.path !== workspace.path)].slice(0, 8);
  try {
    localStorage.setItem(recentKey, JSON.stringify(recent));
  } catch {
    // Workspace links still work when browser storage is unavailable.
  }
}

export function groupDatasets(versions: DatasetVersion[]) {
  const groups = new Map<string, DatasetVersion[]>();
  for (const version of versions) {
    const group = groups.get(version.datasetId);
    if (group) group.push(version);
    else groups.set(version.datasetId, [version]);
  }
  for (const group of groups.values()) group.sort((a, b) => b.version - a.version);
  return Array.from(groups.values()).sort((a, b) => a[0].name.localeCompare(b[0].name));
}

export function datasetLink(version: DatasetVersion) {
  return { view: 'datasets', resourceId: version.datasetId, versionId: version.id } as const;
}

export function useWorkspace(workspacePath: string, initialData?: WorkspaceContents) {
  const [data, setData] = useState(initialData);
  const [error, setError] = useState<unknown>(null);
  const [connection, setConnection] = useState<'connecting' | 'live' | 'reconnecting'>('connecting');
  const sequence = useRef(0);

  const refresh = useCallback(async () => {
    const current = ++sequence.current;
    try {
      const contents = await request<WorkspaceContents>(studioRoutes.contents, { workspacePath });
      if (current === sequence.current) {
        rememberWorkspace(contents.workspace);
        setData(contents);
        setError(null);
      }
    } catch (cause) {
      if (current === sequence.current) setError(cause);
      throw cause;
    }
  }, [workspacePath]);

  useEffect(() => {
    const update = () => void refresh().catch(() => {});
    update();
    return () => { sequence.current++; };
  }, [refresh]);

  // Subscribe only after the workspace has been opened successfully.
  const loaded = Boolean(data);
  useEffect(() => {
    if (!loaded) return;
    const params = new URLSearchParams({ workspacePath });
    const stream = new EventSource(`${studioRoutes.events}?${params}`);
    const update = () => void refresh().catch(() => {});
    stream.onopen = () => {
      setConnection('live');
      update();
    };
    stream.onerror = () => setConnection('reconnecting');
    stream.onmessage = update;
    stream.addEventListener('update', update);
    return () => stream.close();
  }, [loaded, refresh, workspacePath]);

  return { data, error, connection, refresh };
}
