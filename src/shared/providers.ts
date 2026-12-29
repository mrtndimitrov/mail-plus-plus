/** Mail providers that are signed in to in the browser instead of with a password. */
export type Provider = 'google' | 'microsoft'

export const PROVIDER_NAMES: Record<Provider, string> = { google: 'Google', microsoft: 'Microsoft' }

/** Who runs the mail server `host`, if it is one of them. */
export function providerOf(host: string): Provider | null {
  if (/^imap\.(gmail|googlemail)\.com$/i.test(host)) return 'google'
  if (/(^|\.)(outlook|office365|hotmail)\.com$/i.test(host)) return 'microsoft'
  return null
}
