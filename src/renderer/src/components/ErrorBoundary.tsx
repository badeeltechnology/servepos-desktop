import { Component, type ReactNode } from 'react'

// If a screen throws while drawing, React unmounts everything and the window goes white. Show what
// happened and a way back instead. Nothing is lost: orders are saved in the local database.
export default class ErrorBoundary extends Component<{ children: ReactNode }, { error: Error | null }> {
  state = { error: null as Error | null }

  static getDerivedStateFromError(error: Error) {
    return { error }
  }

  componentDidCatch(error: Error, info: { componentStack?: string | null }) {
    console.error('[ui] screen crashed:', error, info?.componentStack)
  }

  render() {
    if (!this.state.error) return this.props.children
    return (
      <div role="alert" className="flex h-screen flex-col items-center justify-center gap-4 bg-n-cream p-8 text-center text-n-ink">
        <div className="cond text-3xl font-bold">This screen hit a problem</div>
        <p className="max-w-[520px] text-base text-n-muted">Your orders are safe: they are saved on this computer. Reload to carry on. If it happens again, note what you opened and send this message to support:</p>
        <code className="max-w-[640px] break-words rounded bg-white px-3 py-2 text-sm">{String(this.state.error.message || this.state.error)}</code>
        <button type="button" onClick={() => window.location.reload()} className="press h-12 rounded-md bg-n-deep px-6 text-base font-bold text-white">Reload</button>
      </div>
    )
  }
}
