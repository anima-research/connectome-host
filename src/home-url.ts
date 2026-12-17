import { isLoopbackOrTailnetHost } from './history-semantic.js';

/** Why `url` can't be a home's near base URL, or undefined: https, or http
 *  to a loopback or tailnet host, with no user, query or fragment. */
export function homeUrlFault(url: string): string | undefined {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return 'is not a URL';
  }
  if (u.username !== '' || u.password !== '') return 'carries a user or password';
  if (u.search !== '' || u.hash !== '') return 'carries a query or a fragment';
  if (u.protocol === 'https:' || (u.protocol === 'http:' && isLoopbackOrTailnetHost(u.hostname))) return undefined;
  return 'is neither https nor http to a loopback or tailnet host';
}
