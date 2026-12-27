import { type ReactNode, useEffect, useRef } from 'react'

export function Modal({ children, onClose }: { children: ReactNode; onClose(): void }) {
  const dialog = useRef<HTMLDialogElement>(null)
  useEffect(() => {
    dialog.current?.showModal()
    // Otherwise the first button gets the focus.
    dialog.current?.querySelector<HTMLElement>('[data-focus]')?.focus()
  }, [])
  return <dialog ref={dialog} onClose={onClose}>{children}</dialog>
}
