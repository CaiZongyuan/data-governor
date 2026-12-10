import { useState } from 'react';
import type { FormEvent } from 'react';
import type { Workspace } from '@data-governor/protocol';
import type { WorkspaceContents } from '@data-governor/protocol/studio';
import { request, routes, studioRoutes } from '@/api';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Field, FieldDescription, FieldGroup, FieldLabel } from '@/components/ui/field';
import { Input } from '@/components/ui/input';
import { workspaceName } from '@/workspace';
import { Icon } from './icons';
import { ErrorNotice } from './studio-ui';

export type WorkspaceAction = 'open' | 'create' | 'receive';

export function WorkspaceDialog({ mode, recent, close, opened }: {
  mode: WorkspaceAction;
  recent: Workspace[];
  close(): void;
  opened(contents: WorkspaceContents): void;
}) {
  const [path, setPath] = useState('');
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const creating = mode === 'create';
  const title = creating ? '创建工作区' : mode === 'receive' ? '选择接收工作区' : '打开工作区';

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (pending || !path.trim()) return;
    setPending(true);
    setError(null);
    try {
      const workspacePath = creating
        ? (await request<Workspace>(routes.createWorkspace, { path: path.trim() })).path
        : path.trim();
      opened(await request<WorkspaceContents>(studioRoutes.contents, { workspacePath }));
    } catch (cause) {
      setError(cause);
    } finally {
      setPending(false);
    }
  }

  return <Dialog open onOpenChange={open => { if (!open && !pending) close(); }}>
    <DialogContent showCloseButton={!pending}>
      <DialogHeader>
        <DialogTitle>{title}</DialogTitle>
        <DialogDescription>{creating ? '选择用于存放目录与数据的本地路径。' : '输入本机上已有工作区的路径。'}</DialogDescription>
      </DialogHeader>
      <form onSubmit={submit} className="studio-form">
        <FieldGroup>
          <Field>
            <FieldLabel htmlFor="workspace-path">工作区路径</FieldLabel>
            <Input id="workspace-path" value={path} onChange={event => setPath(event.target.value)} required disabled={pending}
              placeholder={'C:\\Data\\workspace'} autoComplete="off" spellCheck={false} aria-describedby="workspace-path-help" />
            <FieldDescription id="workspace-path-help">路径相对于本机 Daemon，建议使用绝对路径。</FieldDescription>
          </Field>
        </FieldGroup>
        {!creating && recent.length > 0 && <div className="compact-list">
          {recent.map(workspace => <Button key={workspace.path} variant="ghost" type="button" disabled={pending}
            onClick={() => setPath(workspace.path)} className="resource-row">
            <Icon name="folder" data-icon="inline-start" />
            <span><strong>{workspaceName(workspace.path)}</strong><small>{workspace.path}</small></span>
          </Button>)}
        </div>}
        <ErrorNotice error={error} />
        <DialogFooter>
          <Button type="button" variant="outline" disabled={pending} onClick={close}>取消</Button>
          <Button type="submit" disabled={pending || !path.trim()}>{pending ? '正在打开…' : creating ? '创建' : '打开'}</Button>
        </DialogFooter>
      </form>
    </DialogContent>
  </Dialog>;
}
