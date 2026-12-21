import { createRoot } from 'react-dom/client';
import { locale } from '@data-governor/ui/locale';
import './styles.css';

async function start() {
  document.documentElement.lang = locale;
  const root = createRoot(document.getElementById('root')!);
  const fragment = window.location.hash.slice(1);
  if (fragment) window.history.replaceState(window.history.state, '', `${window.location.pathname}${window.location.search}`);
  if (location.pathname.startsWith('/studio/live/')) {
    const { LiveView } = await import('@/projects/LiveView');
    root.render(<LiveView secret={fragment} />);
    return;
  }
  const ticket = new URLSearchParams(fragment).get('ticket');
  const { request, studioRoutes } = await import('@/api');
  const ready = ticket === null ? Promise.resolve() : request(studioRoutes.session, { ticket });
  const session = ready.then(() => ({}), error => ({ error }));
  const { App } = await import('@/App');
  root.render(<App session={session} />);
}

void start();
