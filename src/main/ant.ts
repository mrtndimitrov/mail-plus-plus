import { execFile, spawn } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { isAbsolute, join } from 'node:path'

/**
 * The Claude Console sign-in of Anthropic's command-line tool. `ant auth login` keeps a profile that
 * Anthropic's library reads when told its name. This app only looks whether there is one.
 */
function configFolder(): string {
  if (process.env.ANTHROPIC_CONFIG_DIR) return process.env.ANTHROPIC_CONFIG_DIR
  if (process.platform === 'win32') return join(process.env.APPDATA || join(homedir(), 'AppData', 'Roaming'), 'Anthropic')
  return join(process.env.XDG_CONFIG_HOME || join(homedir(), '.config'), 'anthropic')
}

/** The profile in use, or null when nobody signed in. */
export function claudeProfile(): string | null {
  const folder = configFolder()
  let name = process.env.ANTHROPIC_PROFILE?.trim() ?? ''
  if (!name) {
    try {
      name = readFileSync(join(folder, 'active_config'), 'utf8').trim()
    } catch { /* None was chosen. */ }
  }
  name ||= 'default'
  return /^[\w.-]{1,100}$/.test(name) && existsSync(join(folder, 'configs', `${name}.json`)) ? name : null
}

const run = (file: string, args: string[]) => new Promise<{ ok: boolean; out: string }>((resolve) => {
  execFile(file, args, { windowsHide: true, timeout: 10_000 }, (error, stdout, stderr) => resolve({ ok: !error, out: `${stdout}${stderr}` }))
})

/** The person's own `ant`, or one of `bundled`. Apache Ant has the same name, but no "auth status". */
async function findAnt(bundled: string[]): Promise<string | null> {
  const windows = process.platform === 'win32'
  const found = await run(windows ? 'where.exe' : 'which', windows ? ['ant'] : ['-a', 'ant'])
  const installed = found.ok ? found.out.split(/\r?\n/).map((line) => line.trim()) : []
  const go = join(process.env.GOBIN || join(homedir(), 'go', 'bin'), windows ? 'ant.exe' : 'ant')
  for (const file of new Set([...installed, go, ...bundled])) {
    if (!isAbsolute(file) || !existsSync(file) || /\.(bat|cmd)$/i.test(file)) continue
    const status = await run(file, ['auth', 'status'])
    if (status.ok && !/apache ant|buildfile/i.test(status.out)) return file
  }
  return null
}

/**
 * Starts `ant auth login` in a console window of its own, which opens the browser. The path travels in a
 * variable that cmd expands only after reading the line, so spaces or symbols in it are just text.
 */
export async function startClaudeSignIn(bundled: string[]): Promise<void> {
  const ant = await findAnt(bundled)
  if (!ant) throw new Error("Anthropic's sign-in tool, ant, is missing. Install the app again, or use an Anthropic API key.")
  if (process.platform !== 'win32' || ant.includes('!')) throw new Error(`Run "${ant}" auth login in a terminal, then come back here.`)
  const shell = process.env.ComSpec || 'cmd.exe'
  const child = spawn(shell, ['/d', '/c', `start "Sign in to Claude" "${shell}" /d /v:on /s /k ""!MAIL_ANT!" auth login"`], {
    env: { ...process.env, MAIL_ANT: ant }, detached: true, stdio: 'ignore', windowsHide: true, windowsVerbatimArguments: true
  })
  child.on('error', () => {})
  child.unref()
}
