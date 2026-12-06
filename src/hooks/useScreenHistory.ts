import { useCallback, useEffect, useRef, useState } from 'react'

export type Screen = 'onboarding' | 'chats' | 'chat' | 'moments' | 'settings' | 'addUser' | 'invite'

export type NavState = {
  honden: true
  screen: Screen
  depth: number
  epoch: number
  momentForm: boolean
}

type HistoryLike = Pick<History, 'state' | 'pushState' | 'replaceState' | 'back'>

export function readNav(history: HistoryLike): NavState | null {
  const state = history.state?.honden
  return state?.honden === true ? (state as NavState) : null
}

export function makeNav(
  screen: Screen,
  depth: number,
  epoch: number,
  momentForm = false,
): NavState {
  return { honden: true, screen, depth, epoch, momentForm }
}

export function writeNav(history: HistoryLike, state: NavState, mode: 'push' | 'replace'): void {
  const next = mode === 'push' ? { ...history.state } : {}
  ;(next as Record<string, unknown>).honden = state
  if (mode === 'push') history.pushState(next, '')
  else history.replaceState(next, '')
}

/** Keeps every HonDen screen in real browser/WebView history without changing the URL. */
export function useScreenHistory(initialScreen: Screen) {
  const initialNavRef = useRef<NavState | null | undefined>(undefined)
  if (initialNavRef.current === undefined) initialNavRef.current = readNav(window.history)
  const initialNav = initialNavRef.current

  const epochRef = useRef(initialNav?.epoch ?? 1)
  const depthRef = useRef(initialNav?.depth ?? 0)
  const pendingBackRef = useRef(false)
  const [screen, setScreen] = useState<Screen>(initialNav?.screen ?? initialScreen)
  const [momentForm, setMomentForm] = useState(initialNav?.momentForm ?? false)
  const screenRef = useRef(screen)
  const momentFormRef = useRef(momentForm)
  screenRef.current = screen
  momentFormRef.current = momentForm

  useEffect(() => {
    if (!initialNav) {
      writeNav(window.history, makeNav(initialScreen, 0, epochRef.current), 'replace')
    }
    const onPopState = () => {
      pendingBackRef.current = false
      const next = readNav(window.history)
      if (!next || next.epoch !== epochRef.current) {
        writeNav(
          window.history,
          makeNav(screenRef.current, 0, epochRef.current, momentFormRef.current),
          'replace',
        )
        return
      }
      depthRef.current = next.depth
      setScreen(next.screen)
      setMomentForm(next.momentForm)
    }
    window.addEventListener('popstate', onPopState)
    return () => window.removeEventListener('popstate', onPopState)
    // The initial entry is established once; later changes are driven by popstate.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  const navigate = useCallback((next: Screen) => {
    if (pendingBackRef.current) return
    const depth = depthRef.current + 1
    writeNav(window.history, makeNav(next, depth, epochRef.current), 'push')
    depthRef.current = depth
    setScreen(next)
    setMomentForm(false)
  }, [])

  /** Replaces the whole stack on auth transitions so Back cannot restore a signed-in screen. */
  const resetRoot = useCallback((next: Screen) => {
    pendingBackRef.current = false
    epochRef.current += 1
    writeNav(window.history, makeNav(next, 0, epochRef.current), 'replace')
    depthRef.current = 0
    setScreen(next)
    setMomentForm(false)
  }, [])

  const setMomentFormOpen = useCallback((open: boolean) => {
    const current = readNav(window.history)
    if (!current || current.epoch !== epochRef.current || pendingBackRef.current) return
    if (open && !current.momentForm) {
      const depth = current.depth + 1
      writeNav(window.history, makeNav(current.screen, depth, epochRef.current, true), 'push')
      depthRef.current = depth
      setMomentForm(true)
    } else if (!open && current.momentForm) {
      pendingBackRef.current = true
      window.history.back()
    }
  }, [])

  /** Returns false only at the root, where Android applies the double-press exit rule. */
  const goBack = useCallback((): boolean => {
    const current = readNav(window.history)
    if (
      !current ||
      current.epoch !== epochRef.current ||
      pendingBackRef.current ||
      (!current.momentForm && current.depth === 0)
    ) {
      return false
    }
    pendingBackRef.current = true
    window.history.back()
    return true
  }, [])

  return { screen, momentForm, navigate, resetRoot, setMomentFormOpen, goBack }
}
