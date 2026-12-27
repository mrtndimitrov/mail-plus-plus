import type { AddressInfo } from 'node:net'
import { SMTPServer } from 'smtp-server'
import { PASSWORD } from './server.ts'

export interface Delivery { from: string; to: string[]; raw: string }

/** An outgoing server that keeps what it is given. Refuses recipients that start with "no-". */
export async function startSmtp(user: string, options: object = {}) {
  const deliveries: Delivery[] = []
  const state = { token: 'token-1', refuse: '' }
  const server = new SMTPServer({
    authMethods: ['PLAIN', 'LOGIN', 'XOAUTH2'], allowInsecureAuth: true, disabledCommands: ['STARTTLS'], logger: false, ...options,
    onAuth: (auth: any, _session: any, done: any) =>
      auth.username === user && (auth.password === PASSWORD || (auth.accessToken && auth.accessToken === state.token))
        ? done(null, { user }) : done(new Error('Invalid login')),
    onRcptTo: (address: { address: string }, _session: any, done: any) =>
      done(address.address.startsWith('no-') ? new Error('No such user') : undefined),
    onData(stream: NodeJS.ReadableStream, session: any, done: any) {
      const chunks: Buffer[] = []
      stream.on('data', (chunk: Buffer) => chunks.push(chunk))
      stream.on('end', () => {
        if (state.refuse) return done(new Error(state.refuse))
        deliveries.push({
          from: session.envelope.mailFrom.address, to: session.envelope.rcptTo.map((r: any) => r.address), raw: Buffer.concat(chunks).toString()
        })
        done()
      })
    }
  })
  server.on('error', () => {})
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  return {
    port: (server.server.address() as AddressInfo).port, deliveries, state,
    stop: () => new Promise<void>((resolve) => server.close(() => resolve()))
  }
}
