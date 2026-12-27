import type { Account } from '../../shared/types.ts'

/** The account's mark: a postage stamp in its own colour, the same everywhere the account appears. */
export function Stamp({ account, large = false }: { account: Account; large?: boolean }) {
  return (
    <span className={`stamp ink-${account.color}${large ? ' large' : ''}`} title={account.email} aria-hidden="true">
      <span>{(account.name || account.email)[0]!.toUpperCase()}</span>
    </span>
  )
}
