import { isLoopbackOrTailnetHost } from './history-semantic.js';

/** Why `url` can't be a base that a path is joined to as text, or undefined:
 *  https, or http to a loopback or tailnet host, with no user, query,
 *  fragment or whitespace. */
export function baseUrlFault(url: string): string | undefined {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return 'is not a URL';
  }
  if (/\s/.test(url)) return 'has whitespace in it';
  if (u.username !== '' || u.password !== '') return 'carries a user or password';
  if (/[?#]/.test(url)) return 'carries a query or a fragment';
  if (u.protocol === 'https:' || (u.protocol === 'http:' && isLoopbackOrTailnetHost(u.hostname))) return undefined;
  return 'is neither https nor http to a loopback or tailnet host';
}
