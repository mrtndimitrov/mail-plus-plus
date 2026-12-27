import type { OutgoingServer, Protocol, Security, ServerSettings } from '../../shared/types.ts'

const PORTS: Record<Protocol, Record<Security, number>> = {
  imap: { tls: 993, starttls: 143, none: 143 },
  pop3: { tls: 995, starttls: 110, none: 110 }
}

interface Props {
  value: ServerSettings
  onChange(change: Partial<ServerSettings>): void
}

export function ServerFields({ value, onChange }: Props) {
  /** Moves a standard port along with the choice it belongs to; a custom port stays. */
  const choose = (change: Partial<Pick<ServerSettings, 'protocol' | 'security'>>) => {
    const next = { ...value, ...change }
    const standard = value.port === PORTS[value.protocol][value.security]
    onChange({ ...change, port: standard ? PORTS[next.protocol][next.security] : value.port })
  }
  return (
    <div className="server">
      <label className="wide">Type
        <select value={value.protocol} onChange={(e) => choose({ protocol: e.target.value as Protocol })}>
          <option value="imap">IMAP (all folders)</option>
          <option value="pop3">POP3 (inbox only)</option>
        </select>
      </label>
      <label className="wide">Server
        <input required value={value.host} onChange={(e) => onChange({ host: e.target.value })} />
      </label>
      <label>Security
        <select value={value.security} onChange={(e) => choose({ security: e.target.value as Security })}>
          <option value="tls">SSL/TLS</option>
          <option value="starttls">STARTTLS</option>
          <option value="none">None</option>
        </select>
      </label>
      <label>Port
        <input type="number" min={1} max={65535} required value={value.port || ''}
          onChange={(e) => onChange({ port: Number(e.target.value) })} />
      </label>
      <label className="wide">Username
        <input value={value.username} placeholder="Same as email address" onChange={(e) => onChange({ username: e.target.value })} />
      </label>
      {value.security === 'none' && (
        <p className="form-warning">Your password and mail will travel unencrypted. Only use this for a server on your own network.</p>
      )}
    </div>
  )
}

const OUTGOING_PORTS: Record<Security, number> = { tls: 465, starttls: 587, none: 25 }

/** The server that sends. It signs in with the same username and password. */
export function OutgoingFields({ value, onChange }: { value: OutgoingServer; onChange(change: Partial<OutgoingServer>): void }) {
  return (
    <details>
      <summary>Outgoing server: {value.host || 'found automatically'}</summary>
      <div className="server">
        <label className="wide">Server
          <input value={value.host} placeholder="Found automatically" onChange={(e) => onChange({ host: e.target.value })} />
          <small>Leave empty to have it looked up the next time you send.</small>
        </label>
        <label>Security
          <select value={value.security} onChange={(e) => {
            const security = e.target.value as Security
            onChange({ security, port: value.port === OUTGOING_PORTS[value.security] ? OUTGOING_PORTS[security] : value.port })
          }}>
            <option value="tls">SSL/TLS</option>
            <option value="starttls">STARTTLS</option>
            <option value="none">None</option>
          </select>
        </label>
        <label>Port
          <input type="number" min={1} max={65535} required value={value.port || ''} onChange={(e) => onChange({ port: Number(e.target.value) })} />
        </label>
        {value.security === 'none' && (
          <p className="form-warning">Your password and mail will travel unencrypted. Only use this for a server on your own network.</p>
        )}
      </div>
    </details>
  )
}
