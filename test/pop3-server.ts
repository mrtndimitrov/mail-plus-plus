import { createServer, type AddressInfo, type Socket } from 'node:net'
import { PASSWORD } from './server.ts'

/** An in-memory POP3 server. Like real ones, it lists what was there at sign-in and allows one session at a time. */
export async function startPop3(user: string, messages: string[], { top = true } = {}) {
  let next = 1
  const box = messages.map((raw) => ({ id: `id-${next++}`, raw }))
  const commands: string[] = []
  const sockets = new Set<Socket>()
  const state = { locked: false, refuseDelete: '' }
  const server = createServer((socket) => {
    let name = ''
    let mine: typeof box | null = null
    const doomed = new Set<string>()
    let input = ''
    sockets.add(socket)
    const say = (text: string) => socket.write(`${text}\r\n`)
    const block = (text: string) => say(`+OK\r\n${text.replace(/^\./gm, '..')}${text.endsWith('\r\n') || !text ? '' : '\r\n'}.`)
    const release = () => { if (mine) state.locked = false; mine = null }
    socket.on('error', () => {})
    socket.on('close', () => { release(); sockets.delete(socket) })
    say('+OK ready')
    socket.on('data', (data) => {
      input += data
      for (let end; (end = input.indexOf('\r\n')) >= 0;) {
        const [verb, ...args] = input.slice(0, end).split(' ')
        input = input.slice(end + 2)
        commands.push(verb!)
        const message = mine?.[Number(args[0]) - 1]
        if (verb === 'USER') { name = args[0]!; say('+OK') }
        else if (verb === 'PASS') {
          if (name !== user || args.join(' ') !== PASSWORD) say('-ERR [AUTH] no')
          else if (state.locked) say('-ERR [IN-USE] locked')
          else { state.locked = true; mine = [...box]; say('+OK') }
        }
        else if (verb === 'QUIT') {
          for (const id of doomed) box.splice(box.findIndex((m) => m.id === id), 1)
          release(); say('+OK bye'); socket.end() }
        else if (!mine) say('-ERR sign in first')
        else if (verb === 'DELE' && message) {
          if (message.id === state.refuseDelete) say('-ERR not this one')
          else { doomed.add(message.id); say('+OK') }
        }
        else if (verb === 'UIDL') block(mine.map((m, i) => `${i + 1} ${m.id}\r\n`).join(''))
        else if (verb === 'TOP' && top && message) block(`${message.raw.split('\r\n\r\n')[0]}\r\n\r\n`)
        else if (verb === 'RETR' && message) block(message.raw)
        else say('-ERR unknown')
      }
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  return {
    port: (server.address() as AddressInfo).port,
    box, commands, state,
    append: (raw: string) => { box.push({ id: `id-${next++}`, raw }) },
    stop: () => new Promise<void>((resolve) => {
      server.close(() => resolve())
      for (const socket of sockets) socket.destroy()
    })
  }
}
