import { t } from '@data-governor/ui/locale';
import { useState } from 'react';
import type { FormEvent } from 'react';
import type { Workspace } from '@data-governor/protocol';
import type { WorkspaceContents, WorkspaceDiscovery } from '@data-governor/protocol/studio';
import { request, routes, studioRoutes } from '@/api';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Field, FieldDescription, FieldGroup, FieldLabel } from '@/components/ui/field';
import { Input } from '@/components/ui/input';
import { workspaceName } from '@/workspace';
import { Icon } from './icons';
import { ErrorNotice } from './studio-ui';

export type WorkspaceAction = 'open' | 'create' | 'receive' | 'discover';

export function WorkspaceDialog({ mode, recent, close, opened }: {
  mode: WorkspaceAction;
  recent: Workspace[];
  close(): void;
  opened(contents: WorkspaceContents): void;
}) {
  const [path, setPath] = useState('');
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [discovery, setDiscovery] = useState<WorkspaceDiscovery>();
  const creating = mode === 'create';
  const discovering = mode === 'discover';
  const title = { create: t('创建工作区'), receive: t('选择接收工作区'), discover: t('查找已有工作区'), open: t('打开工作区') }[mode];

  async function run(action: () => Promise<void>) {
    if (pending) return;
    setPending(true);
    setError(null);
    try {
      await action();
    } catch (cause) {
      setError(cause);
    } finally {
      setPending(false);
    }
  }

  const open = async (workspacePath: string) => opened(await request<WorkspaceContents>(studioRoutes.contents, { workspacePath }));
  function submit(event: FormEvent) {
    event.preventDefault();
    const directory = path.trim();
    if (!directory) return;
    void run(async () => {
      if (discovering) {
        setDiscovery(undefined);
        setDiscovery(await request<WorkspaceDiscovery>(studioRoutes.discoverWorkspaces, { path: directory }));
      } else {
        await open(creating ? (await request<Workspace>(routes.createWorkspace, { path: directory })).path : directory);
      }
    });
  }

  return <Dialog open onOpenChange={open => { if (!open && !pending) close(); }}>
    <DialogContent showCloseButton={!pending}>
      <DialogHeader>
        <DialogTitle>{title}</DialogTitle>
        <DialogDescription>{discovering ? t('扫描这个目录及其下三层目录，找回以前创建的工作区。')
          : creating ? t('选择用于存放目录与数据的本地路径。') : t('输入本机上已有工作区的路径。')}</DialogDescription>
      </DialogHeader>
      <form onSubmit={submit} className="studio-form">
        <FieldGroup>
          <Field>
            <FieldLabel htmlFor="workspace-path">{discovering ? t('要查找的目录') : t('工作区路径')}</FieldLabel>
            <Input id="workspace-path" value={path} onValueChange={value => { setPath(value); setDiscovery(undefined); }} required disabled={pending}
              placeholder={/Windows/.test(navigator.userAgent) ? 'C:\\Data\\workspace' : '/data/workspace'} autoComplete="off" spellCheck={false} aria-describedby="workspace-path-help" />
            <FieldDescription id="workspace-path-help">{t('路径相对于本机 Daemon，建议使用绝对路径。')}</FieldDescription>
          </Field>
        </FieldGroup>
        {!creating && <div className="compact-list">
          {(discovering ? discovery?.workspaces ?? [] : recent).map(workspace => <Button key={workspace.path} variant="ghost" type="button" disabled={pending}
            onClick={() => { if (discovering) void run(() => open(workspace.path)); else setPath(workspace.path); }} className="resource-row">
            <Icon name="folder" data-icon="inline-start" />
            <span><strong>{workspaceName(workspace.path)}</strong><small>{workspace.path}</small></span>
          </Button>)}
        </div>}
        {discovery && <p className="muted" role="status">{discovery.workspaces.length ? t('找到 {0} 个工作区。', discovery.workspaces.length) : t('未找到工作区。')}
          {discovery.truncated && t('已达到扫描上限，可选择更具体的目录继续查找。')}</p>}
        <ErrorNotice error={error} />
        <DialogFooter>
          <Button type="button" variant="outline" disabled={pending} onClick={close}>{t('取消')}</Button>
          <Button type="submit" disabled={pending || !path.trim()}>{discovering ? t('查找') : pending ? t('正在打开…') : creating ? t('创建') : t('打开')}</Button>
        </DialogFooter>
      </form>
    </DialogContent>
  </Dialog>;
}
