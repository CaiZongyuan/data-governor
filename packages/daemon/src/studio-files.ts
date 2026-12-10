import { lstat, readFile, realpath, stat } from 'node:fs/promises';
import { extname, isAbsolute, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { AppError } from '@data-governor/protocol';
import type { Context } from 'hono';

const defaultDirectory = fileURLToPath(new URL('../../../apps/studio/dist/', import.meta.url));
const contentTypes = new Map([
  ['.html', 'text/html; charset=utf-8'], ['.css', 'text/css; charset=utf-8'], ['.js', 'text/javascript; charset=utf-8'],
  ['.mjs', 'text/javascript; charset=utf-8'], ['.json', 'application/json'], ['.map', 'application/json'],
  ['.svg', 'image/svg+xml'], ['.png', 'image/png'], ['.ico', 'image/x-icon'], ['.jpg', 'image/jpeg'],
  ['.jpeg', 'image/jpeg'], ['.webp', 'image/webp'], ['.avif', 'image/avif'], ['.woff', 'font/woff'],
  ['.woff2', 'font/woff2'], ['.ttf', 'font/ttf'], ['.wasm', 'application/wasm'],
]);

function missingStudioFile(): AppError {
  return new AppError('NOT_FOUND', 'The Studio build or requested asset could not be found.', 404);
}

export async function serveStudioFile(c: Context, directory = defaultDirectory): Promise<Response> {
  const url = new URL(c.req.url);
  if (url.pathname === '/studio') return c.redirect(`/studio/${url.search}`, 308);

  let pathname: string;
  try {
    pathname = decodeURIComponent(url.pathname.slice('/studio/'.length));
  } catch {
    throw missingStudioFile();
  }
  const segments = (pathname || 'index.html').split('/');
  if (segments.some(segment => !/^[a-z0-9_-][a-z0-9._-]*$/i.test(segment) || segment.endsWith('.'))) {
    throw missingStudioFile();
  }
  const contentType = contentTypes.get(extname(segments.at(-1)!).toLowerCase());
  if (!contentType) throw missingStudioFile();

  try {
    if (!(await lstat(directory.replace(/[\\/]+$/, ''))).isDirectory()) throw missingStudioFile();
    const root = await realpath(directory);
    const file = await realpath(resolve(root, ...segments));
    const location = relative(root, file);
    if (!location || isAbsolute(location) || location === '..' || location.startsWith(`..${sep}`) || !(await stat(file)).isFile()) {
      throw missingStudioFile();
    }
    return c.body(await readFile(file), 200, {
      'Content-Type': contentType,
      'Content-Security-Policy': "frame-ancestors 'none'",
      'Referrer-Policy': 'no-referrer',
    });
  } catch (error) {
    if (['ENOENT', 'ENOTDIR', 'ELOOP'].includes((error as NodeJS.ErrnoException).code ?? '')) throw missingStudioFile();
    throw error;
  }
}
