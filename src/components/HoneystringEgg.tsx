import { useEffect, useRef } from 'react'

export const HONEY_TAP_COUNT = 7
export const HONEY_TAP_WINDOW_MS = 3000
const HONEY_EGG_LIFETIME_MS = 6000
const DOT_COUNT = 12
const SVG_WIDTH = 1000
const SVG_HEIGHT = 240
const MID_Y = SVG_HEIGHT / 2
const AMPLITUDE = 58
const STRING_STEPS = 160

/** y = sin(πx)·cos(2π·98t) + 0.4·sin(2πx)·cos(2π·196t), x ∈ [0, 1] */
export function honeyStringValue(x: number, t: number, phase = 0): number {
  return (
    Math.sin(Math.PI * x) * Math.cos(2 * Math.PI * 98 * t + phase) +
    0.4 * Math.sin(2 * Math.PI * x) * Math.cos(2 * Math.PI * 196 * t + phase * 2)
  )
}

function toSvgY(displacement: number): number {
  return MID_Y - displacement * AMPLITUDE
}

function buildStringPath(t: number): string {
  const commands: string[] = []
  for (let i = 0; i <= STRING_STEPS; i += 1) {
    const x = i / STRING_STEPS
    const px = x * SVG_WIDTH
    const py = toSvgY(honeyStringValue(x, t))
    commands.push(`${i === 0 ? 'M' : 'L'}${px.toFixed(1)} ${py.toFixed(1)}`)
  }
  return commands.join(' ')
}

function seededPhases(): number[] {
  const raw = Array.from({ length: DOT_COUNT }, () => Math.random() * Math.PI * 2)
  const mean = raw.reduce((sum, phase) => sum + phase, 0) / DOT_COUNT
  return raw.map((phase) => phase - mean)
}

type Props = {
  onClose: () => void
}

export default function HoneystringEgg({ onClose }: Props) {
  const onCloseRef = useRef(onClose)
  onCloseRef.current = onClose

  const pathRef = useRef<SVGPathElement | null>(null)
  const dotGroups = useRef<Array<SVGGElement | null>>([])
  const dotHalos = useRef<Array<SVGCircleElement | null>>([])
  const dotCores = useRef<Array<SVGCircleElement | null>>([])
  const phasesRef = useRef<number[]>([])
  if (phasesRef.current.length === 0) phasesRef.current = seededPhases()

  const audioContextRef = useRef<AudioContext | null>(null)
  const stopAudioRef = useRef<(() => void) | null>(null)

  useEffect(() => {
    const dismiss = () => onCloseRef.current()
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') dismiss()
    }
    window.addEventListener('keydown', onKeyDown)
    const lifetime = window.setTimeout(dismiss, HONEY_EGG_LIFETIME_MS)
    return () => {
      window.removeEventListener('keydown', onKeyDown)
      window.clearTimeout(lifetime)
    }
  }, [])

  useEffect(() => {
    const phases = phasesRef.current
    let frame = 0
    let previous = performance.now()
    const started = previous

    const render = (now: number) => {
      const t = (now - started) / 1000
      const dt = Math.min(0.05, Math.max(0, (now - previous) / 1000))
      previous = now

      const averagePhase = phases.reduce((sum, phase) => sum + phase, 0) / DOT_COUNT
      const sync = 1 - Math.exp(-dt / 0.55)
      for (let i = 0; i < DOT_COUNT; i += 1) {
        phases[i] += (averagePhase - phases[i]) * sync
      }

      pathRef.current?.setAttribute('d', buildStringPath(t))

      for (let i = 0; i < DOT_COUNT; i += 1) {
        const x = (i + 0.5) / DOT_COUNT
        const phase = phases[i]
        const local = honeyStringValue(x, t, phase)
        const glow = Math.min(1, Math.abs(local) / 1.1)
        const px = x * SVG_WIDTH
        const py = toSvgY(honeyStringValue(x, t))

        dotGroups.current[i]?.setAttribute('transform', `translate(${px.toFixed(1)} ${py.toFixed(1)})`)
        dotHalos.current[i]?.setAttribute('r', (12 + glow * 12).toFixed(1))
        dotHalos.current[i]?.setAttribute('opacity', (0.12 + glow * 0.55).toFixed(3))
        dotCores.current[i]?.setAttribute('r', (4.2 + glow * 3.4).toFixed(1))
        dotCores.current[i]?.setAttribute('opacity', (0.4 + glow * 0.6).toFixed(3))
      }

      frame = window.requestAnimationFrame(render)
    }

    frame = window.requestAnimationFrame(render)
    return () => window.cancelAnimationFrame(frame)
  }, [])

  useEffect(
    () => () => {
      stopAudioRef.current?.()
      const context = audioContextRef.current
      audioContextRef.current = null
      if (context && context.state !== 'closed') void context.close()
    },
    [],
  )

  function pluck() {
    const AudioCtor =
      window.AudioContext ??
      (window as typeof window & { webkitAudioContext?: typeof AudioContext }).webkitAudioContext
    if (!AudioCtor) return

    stopAudioRef.current?.()
    const context = audioContextRef.current ?? new AudioCtor()
    audioContextRef.current = context
    if (context.state === 'suspended') void context.resume()

    const now = context.currentTime
    const master = context.createGain()
    master.gain.setValueAtTime(0.35, now)
    master.connect(context.destination)

    const partials: Array<{ frequency: number; gain: number; type: OscillatorType }> = [
      { frequency: 98, gain: 1.0, type: 'triangle' },
      { frequency: 196, gain: 0.4, type: 'sine' },
      { frequency: 294, gain: 0.15, type: 'sine' },
    ]
    const oscillators: OscillatorNode[] = []

    for (const partial of partials) {
      const oscillator = context.createOscillator()
      oscillator.type = partial.type
      oscillator.frequency.setValueAtTime(partial.frequency, now)

      const envelope = context.createGain()
      envelope.gain.setValueAtTime(0.0001, now)
      envelope.gain.exponentialRampToValueAtTime(partial.gain, now + 0.02)
      envelope.gain.exponentialRampToValueAtTime(0.0001, now + 2.5)

      oscillator.connect(envelope)
      envelope.connect(master)
      oscillator.start(now)
      oscillator.stop(now + 2.5)
      oscillators.push(oscillator)
    }

    stopAudioRef.current = () => {
      for (const oscillator of oscillators) {
        try {
          oscillator.stop()
        } catch {
          // Already stopped.
        }
      }
      try {
        master.disconnect()
      } catch {
        // Already disconnected.
      }
      stopAudioRef.current = null
    }
  }

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="Honeystring"
      onClick={() => onCloseRef.current()}
      className="fixed inset-0 z-[100] flex cursor-pointer select-none flex-col items-center justify-center overflow-hidden px-4"
      style={{
        background:
          'radial-gradient(circle at 50% 48%, #FFF7F2 0%, #FFE9F0 46%, #FFF7F2 100%)',
      }}
    >
      <div
        aria-hidden="true"
        className="pointer-events-none absolute left-1/2 top-1/2 h-[52vmin] w-[76vmin] -translate-x-1/2 -translate-y-1/2 rounded-full"
        style={{
          background:
            'radial-gradient(circle, rgba(255, 107, 157, 0.18) 0%, rgba(246, 211, 101, 0.16) 42%, rgba(255, 247, 242, 0) 72%)',
        }}
      />

      <svg
        viewBox={`0 0 ${SVG_WIDTH} ${SVG_HEIGHT}`}
        className="relative w-full max-w-5xl"
        style={{ maxHeight: '48vh' }}
        aria-hidden="true"
      >
        <defs>
          <linearGradient id="hs-gold" x1="0%" y1="0%" x2="100%" y2="0%">
            <stop offset="0%" stopColor="#F6D36B" />
            <stop offset="50%" stopColor="#F2A93B" />
            <stop offset="100%" stopColor="#F6D36B" />
          </linearGradient>
          <filter id="hs-string-glow" x="-20%" y="-80%" width="140%" height="260%">
            <feGaussianBlur stdDeviation="5" result="blur" />
            <feMerge>
              <feMergeNode in="blur" />
              <feMergeNode in="SourceGraphic" />
            </feMerge>
          </filter>
          <filter id="hs-dot-glow" x="-300%" y="-300%" width="700%" height="700%">
            <feGaussianBlur stdDeviation="4" result="blur" />
            <feMerge>
              <feMergeNode in="blur" />
              <feMergeNode in="SourceGraphic" />
            </feMerge>
          </filter>
        </defs>

        <path
          ref={pathRef}
          d={buildStringPath(0)}
          fill="none"
          stroke="url(#hs-gold)"
          strokeWidth="3.2"
          strokeLinecap="round"
          filter="url(#hs-string-glow)"
        />

        <g filter="url(#hs-dot-glow)">
          {Array.from({ length: DOT_COUNT }, (_, index) => {
            const initialX = ((index + 0.5) / DOT_COUNT) * SVG_WIDTH
            return (
              <g
                key={index}
                ref={(element) => {
                  dotGroups.current[index] = element
                }}
                transform={`translate(${initialX.toFixed(1)} ${MID_Y})`}
              >
                <circle
                  ref={(element) => {
                    dotHalos.current[index] = element
                  }}
                  r="12"
                  fill="#FF6B9D"
                  opacity="0.35"
                />
                <circle
                  ref={(element) => {
                    dotCores.current[index] = element
                  }}
                  r="4.2"
                  fill="#FFE08A"
                  stroke="#FF6B9D"
                  strokeWidth="1.6"
                  opacity="0.6"
                />
              </g>
            )
          })}
        </g>
      </svg>

      <p
        className="relative mt-2 text-center text-[13px] font-semibold leading-relaxed tracking-[0.01em]"
        style={{ color: '#D94F7A' }}
      >
        HONEYSTRING — G2 · 98 Hz · stay loose, stay grounded
      </p>

      <button
        type="button"
        onClick={(event) => {
          event.stopPropagation()
          pluck()
        }}
        className="relative mt-5 min-h-11 rounded-full px-5 py-2 text-[13px] font-bold transition hover:brightness-95 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#FF6B9D]"
        style={{
          border: '1px solid #FF6B9D',
          background: '#FFF7F2',
          color: '#D94F7A',
          boxShadow: '0 6px 20px rgba(255, 107, 157, 0.24)',
        }}
      >
        pluck it
      </button>
    </div>
  )
}
