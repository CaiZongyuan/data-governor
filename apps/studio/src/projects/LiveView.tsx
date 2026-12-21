import { t } from '@data-governor/ui/locale';
import { useEffect, useState } from 'react';
import type { Project } from '@data-governor/protocol/project';
import { ProjectRenderer } from '@data-governor/view-sdk';

export function LiveView({ secret }: { secret: string }) {
  const [project, setProject] = useState<Project>();
  const [message, setMessage] = useState(t('正在核对嵌入授权…'));
  useEffect(() => {
    const controller = new AbortController();
    let poll: number;
    let expiry: number;
    function close() {
      controller.abort();
      clearTimeout(poll);
      clearTimeout(expiry);
    }
    function clear() {
      if (controller.signal.aborted) return;
      close();
      setProject(undefined);
      setMessage(t('嵌入授权已失效或无法验证，请联系分享者。'));
    }
    async function verify(loaded: boolean) {
      if (window.parent === window || !/^[a-f0-9]{64}$/.test(secret)) return clear();
      try {
        const response = await fetch(`${location.pathname}/data${loaded ? '?check=1' : ''}`, {
          mode: 'same-origin', credentials: 'omit', cache: 'no-store', redirect: 'error',
          signal: AbortSignal.any([controller.signal, AbortSignal.timeout(5000)]), headers: { 'X-DG-Live': secret },
        });
        if (!response.ok) return clear();
        if (!loaded) {
          const result: { project: Project; expiresAt: number } = await response.json();
          if (controller.signal.aborted || result.expiresAt <= Date.now()) return clear();
          setProject(result.project);
          expiry = window.setTimeout(clear, result.expiresAt - Date.now());
        }
        if (!controller.signal.aborted) poll = window.setTimeout(() => void verify(true), 3000);
      } catch { clear(); }
    }
    void verify(false);
    window.addEventListener('pagehide', clear);
    return () => { close(); window.removeEventListener('pagehide', clear); };
  }, [secret]);
  return <main className="mx-auto max-w-6xl p-4">
    {project ? <>
      <h1 className="break-words text-xl font-semibold">{project.name}</h1>
      <p className="muted mb-4 break-words">{project.views[0].title} · r{project.revision} {t('· 只读')}</p>
      <ProjectRenderer project={project} />
    </> : <p role="status">{message}</p>}
  </main>;
}
