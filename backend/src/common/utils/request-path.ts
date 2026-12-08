/** Remove only the literal query delimiter; encoded %3F remains path data. */
export function requestPath(url: string | undefined): string {
  return url ? url.split('?', 1)[0] : '[UNKNOWN_PATH]';
}
