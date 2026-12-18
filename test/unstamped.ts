export function unstamped(text: string): string {
  return text.replace(/^\[\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?Z\] /gm, '');
}
