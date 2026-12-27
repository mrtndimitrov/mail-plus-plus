import { type DragEvent, type KeyboardEvent, useEffect, useRef, useState } from 'react'

/** Lets the items of a list be dragged, or moved with Alt+Up and Alt+Down. `handle` is the selector of an item's focusable handle. */
export function useReorder(order: number[], onOrder: (ids: number[]) => void, handle: (id: number) => string) {
  const [dragged, setDragged] = useState<number | null>(null)
  const [drop, setDrop] = useState<{ id: number; after: boolean } | null>(null)
  /** Moved with the keyboard. It loses the focus when its place in the page changes. */
  const moved = useRef<number | null>(null)
  useEffect(() => {
    if (moved.current !== null) document.querySelector<HTMLElement>(handle(moved.current))?.focus()
    moved.current = null
  }, [order.join()])

  return {
    dropClass: (id: number) =>
      `${dragged === id ? ' dragged' : ''}${drop?.id === id && dragged !== id ? (drop.after ? ' drop-after' : ' drop-before') : ''}`,
    item: (id: number) => ({
      onDragOver(event: DragEvent<HTMLElement>) {
        if (dragged === null) return
        event.preventDefault()
        const box = event.currentTarget.getBoundingClientRect()
        const after = event.clientY > box.top + box.height / 2
        if (drop?.id !== id || drop.after !== after) setDrop({ id, after })
      },
      onDrop(event: DragEvent) {
        if (dragged === null || !drop) return
        event.preventDefault()
        const next = order.filter((other) => other !== dragged)
        if (drop.id !== dragged) next.splice(next.indexOf(drop.id) + +drop.after, 0, dragged)
        if (drop.id !== dragged && next.join() !== order.join()) onOrder(next)
      }
    }),
    drag: (id: number) => ({
      draggable: order.length > 1,
      onDragStart(event: DragEvent) {
        event.dataTransfer.effectAllowed = 'move'
        event.dataTransfer.setData('text/plain', '')
        setDragged(id)
      },
      onDragEnd() {
        setDragged(null)
        setDrop(null)
      }
    }),
    onKeyDown: (id: number) => (event: KeyboardEvent) => {
      const step = event.altKey && { ArrowUp: -1, ArrowDown: 1 }[event.key]
      if (!step) return
      event.preventDefault()
      const to = order.indexOf(id) + step
      if (to < 0 || to >= order.length) return
      const next = order.filter((other) => other !== id)
      next.splice(to, 0, id)
      moved.current = id
      onOrder(next)
    }
  }
}
