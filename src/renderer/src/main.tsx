import '@fontsource-variable/onest/wght.css'
import './styles.css'
import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import type { MailApi } from '../../shared/types.ts'
import { App } from './App.tsx'
import { ComposeWindow } from './Compose.tsx'
import { loadRemembered } from './remember.ts'

declare global {
  interface Window {
    mail: MailApi
  }
}

await loadRemembered()

createRoot(document.getElementById('root')!).render(
  <StrictMode>{new URLSearchParams(location.search).has('compose') ? <ComposeWindow /> : <App />}</StrictMode>
)
