export function printableUrl(value: string): string {
  const url = URL.canParse(value) ? new URL(value) : null
  return url?.host ? `${url.origin}${url.pathname}` : "<unreadable endpoint>"
}
