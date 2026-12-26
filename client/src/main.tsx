import { StrictMode, Suspense } from 'react'
import { createRoot } from 'react-dom/client'
import { QueryClientProvider } from '@tanstack/react-query'
import { ErrorBoundary } from './components/ErrorBoundary'
import { ThemeProvider } from './contexts/ThemeContext'
import { MotionProvider } from './contexts/MotionContext'
import { ThemedToaster } from './components/ThemedToaster'
import VersionWatcher from './components/VersionWatcher'
import i18n from './i18n'
// Imported here, not from index.css: Tailwind joins CSS imports without their font files.
import '@fontsource-variable/inter/index.css'
import '@fontsource-variable/plus-jakarta-sans/index.css'
import './index.css'
import App from './App.tsx'
import { queryClient } from './lib/queryClient'

// Titles and labels that the server composes come in the language of the request, so they are read again.
i18n.on('languageChanged', () => void queryClient.invalidateQueries())

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <ThemeProvider>
      <MotionProvider>
        <ErrorBoundary>
          <QueryClientProvider client={queryClient}>
            <Suspense fallback={null}>
              <App />
            </Suspense>
            <VersionWatcher />
            <ThemedToaster />
          </QueryClientProvider>
        </ErrorBoundary>
      </MotionProvider>
    </ThemeProvider>
  </StrictMode>,
)
