import { recall, remember } from './remember.ts'
import { type KeyboardEvent, type PointerEvent, useLayoutEffect, useRef, useState } from 'react'

const STEP = 16

interface Props {
  label: string
  /** The CSS variable that holds the width, also the name it is remembered under. */
  variable: '--sidebar-width' | '--list-width'
  min: number
  /** The narrowest the reader may get; styles.css holds the same limits for small windows. */
  readerMin: number
}

/** The draggable edge of the panel right before it. Double-click restores the default width. */
export function Splitter({ label, variable, min, readerMin }: Props) {
  const bar = useRef<HTMLDivElement>(null)
  const drag = useRef<{ x: number; width: number } | null>(null)
  const [range, setRange] = useState({ now: min, max: min })

  const measure = () => {
    const panel = bar.current!.previousElementSibling!.getBoundingClientRect().width
    const reader = bar.current!.parentElement!.querySelector('.reader')!.getBoundingClientRect().width
    return { now: Math.round(panel), max: Math.round(panel + Math.max(0, reader - readerMin)) }
  }

  const apply = (width: number | null) => {
    const { style } = bar.current!.parentElement!
    if (width === null) style.removeProperty(variable)
    else style.setProperty(variable, `${Math.round(Math.max(min, Math.min(measure().max, width)))}px`)
    setRange(measure())
  }

  const save = () => {
    const width = bar.current!.parentElement!.style.getPropertyValue(variable)
    remember(variable, width)
  }

  // Applied unclamped: a small window narrows the panel for now without losing the chosen width.
  useLayoutEffect(() => {
    const saved = recall(variable)
    if (saved) bar.current!.parentElement!.style.setProperty(variable, saved)
    setRange(measure())
  }, [])

  const onPointerDown = (event: PointerEvent) => {
    if (event.button !== 0) return
    // The message is a frame of its own, and dragging across it crashes the window unless it ignores the mouse.
    bar.current!.parentElement!.classList.add('resizing')
    bar.current!.setPointerCapture(event.pointerId)
    drag.current = { x: event.clientX, width: measure().now }
  }

  const onPointerMove = (event: PointerEvent) => {
    if (drag.current) apply(drag.current.width + event.clientX - drag.current.x)
  }

  const onDragEnd = () => {
    if (!drag.current) return
    drag.current = null
    bar.current?.parentElement?.classList.remove('resizing')
    save()
  }

  const onKeyDown = (event: KeyboardEvent) => {
    const step = { ArrowLeft: -STEP, ArrowRight: STEP }[event.key]
    if (!step) return
    event.preventDefault()
    apply(measure().now + step)
    save()
  }

  return (
    <div ref={bar} className={`splitter splitter${variable.slice(1)}`} role="separator" aria-orientation="vertical" aria-label={label}
      aria-valuemin={min} aria-valuemax={range.max} aria-valuenow={range.now} tabIndex={0}
      onPointerDown={onPointerDown} onPointerMove={onPointerMove} onLostPointerCapture={onDragEnd}
      onDoubleClick={() => { apply(null); save() }} onKeyDown={onKeyDown} />
  )
}
