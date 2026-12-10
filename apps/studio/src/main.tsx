import { createRoot } from 'react-dom/client';
import { request, studioRoutes } from '@/api';
import { App } from '@/App';
import './styles.css';

// A launch ticket is single use. Remove it from history before any network request.
const ticket = new URLSearchParams(window.location.hash.slice(1)).get('ticket');
if (ticket !== null) {
  window.history.replaceState(window.history.state, '', `${window.location.pathname}${window.location.search}`);
}

async function start() {
  if (ticket !== null) await request(studioRoutes.session, { ticket });
}

const session = start().then(() => ({}), error => ({ error }));
createRoot(document.getElementById('root')!).render(<App session={session} />);
