import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import './index.css'
import App from './App.tsx'

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App />
  </StrictMode>,
)

// Debug hook for timing the AI calls from the console: open the app with ?debug.
if (new URLSearchParams(location.search).has("debug")) {
  import("./lib/ai").then((m) => ((window as unknown as { __ft: unknown }).__ft = m));
}
