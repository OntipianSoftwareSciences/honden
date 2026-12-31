import { useEffect, useRef, useState, type ReactNode } from 'react'
import ConnectionPill from '../components/ConnectionPill'
import CuteLoader from '../components/CuteLoader'
import HoneystringEgg, {
  HONEY_TAP_COUNT,
  HONEY_TAP_WINDOW_MS,
} from '../components/HoneystringEgg'
import type { ChatMessage, ConnectionDetail, ConnectionStatus } from '../types'
import type { Thread } from '../store/messages'

type Props = {
  threads: Thread[]
  messages: ChatMessage[]
  connection: ConnectionStatus
  connectionDetail?: ConnectionDetail
  loading?: boolean
  onRetry: () => void
  onOpenSettings: () => void
  onOpenThread: (id: string) => void
  onNewThread: (name: string) => void
  onAddUser: () => void
  onCreateGroup?: (name: string, members: string[]) => Promise<string | null>
  onOpenMoments?: () => void
  hasNewMoment?: boolean
  compact?: boolean
  headerUserButton?: ReactNode
}

export default function EmptyChat({
  threads,
  messages,
  connection,
  connectionDetail,
  loading = false,
  onRetry,
  onOpenSettings,
  onOpenThread,
  onNewThread,
  onAddUser,
  onCreateGroup,
  onOpenMoments,
  hasNewMoment = false,
  compact = false,
  headerUserButton,
}: Props) {
  const [newMessage, setNewMessage] = useState(false)
  const [name, setName] = useState('')
  const [newGroup, setNewGroup] = useState(false)
  const [groupName, setGroupName] = useState('')
  const [groupMembers, setGroupMembers] = useState<string[]>([])
  const [groupError, setGroupError] = useState('')
  const [groupBusy, setGroupBusy] = useState(false)
  const [honeyEggOpen, setHoneyEggOpen] = useState(false)
  const logoTaps = useRef<number[]>([])
  const logoTapTimer = useRef<number | null>(null)

  const dmThreads = threads.filter((t) => t.kind !== 'group' && t.username !== 'everyone')

  useEffect(
    () => () => {
      if (logoTapTimer.current !== null) window.clearTimeout(logoTapTimer.current)
    },
    [],
  )

  function clearLogoTapTimer() {
    if (logoTapTimer.current !== null) {
      window.clearTimeout(logoTapTimer.current)
      logoTapTimer.current = null
    }
  }

  function handleHoneyLogoTap() {
    if (!onOpenMoments) return
    const now = Date.now()
    const recent = logoTaps.current.filter((time) => now - time < HONEY_TAP_WINDOW_MS)
    recent.push(now)
    if (recent.length >= HONEY_TAP_COUNT) {
      logoTaps.current = []
      clearLogoTapTimer()
      setHoneyEggOpen(true)
      return
    }
    logoTaps.current = recent
    if (logoTapTimer.current === null) {
      logoTapTimer.current = window.setTimeout(() => {
        logoTapTimer.current = null
        const taps = logoTaps.current
        logoTaps.current = []
        if (taps.length === 1) onOpenMoments()
      }, HONEY_TAP_WINDOW_MS)
    }
  }

  function start() {
    const value = name.trim()
    if (!value) return
    onNewThread(value)
    setName('')
    setNewMessage(false)
  }

  function toggleGroupMember(username: string) {
    setGroupMembers((current) => current.includes(username) ? current.filter((m) => m !== username) : [...current, username])
  }

  async function createGroup() {
    if (!onCreateGroup) return
    const value = groupName.trim()
    if (!value) return
    if (groupMembers.length < 1) { setGroupError('Pick at least one person to add.'); return }
    setGroupBusy(true)
    setGroupError('')
    const err = await onCreateGroup(value, groupMembers)
    setGroupBusy(false)
    if (err) { setGroupError(err); return }
    setGroupName('')
    setGroupMembers([])
    setNewGroup(false)
  }

  return (
    <main className={`screen-fade h-full w-full bg-warm-cream ${compact ? '' : 'min-h-screen'}`}>
      <div className={`flex h-full w-full flex-col border-0 bg-white ${compact ? '' : 'min-h-screen'}`}>
        <header className={`flex shrink-0 flex-wrap items-center gap-x-2 gap-y-2 border-b border-border sm:gap-x-3 ${compact ? 'px-4 py-3' : 'px-4 py-3 sm:px-6 sm:py-4'}`}>
          {onOpenMoments ? (
            <button
              type="button"
              onClick={handleHoneyLogoTap}
              aria-label="Open Honey Moments"
              className={`honey-activation shrink-0 text-2xl${hasNewMoment ? ' honey-activation--new' : ''}`}
            >
              🍯
              {hasNewMoment && <span className="honey-activation__dot" aria-hidden="true" />}
            </button>
          ) : (
            <span className="hidden h-8 w-8 shrink-0 items-center justify-center rounded-2xl bg-soft-blush text-lg sm:flex" aria-hidden="true">
              🍯
            </span>
          )}
          <h2 className="readable-text whitespace-nowrap font-bold text-warm-charcoal">HonDen</h2>
          <ConnectionPill status={connection} detail={connectionDetail} onRetry={onRetry} />
          {headerUserButton}
          {!compact && (
            <button
              type="button"
              onClick={onOpenSettings}
              className="ml-auto shrink-0 rounded-xl border border-border px-3 py-2 text-sm font-bold text-pink-ink hover:bg-soft-blush focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-heart-pink sm:px-4"
            >
              Settings
            </button>
          )}
        </header>

        <section className={compact ? 'touch-scroll min-h-0 flex-1 overflow-y-auto overflow-x-hidden p-4' : 'touch-scroll min-h-0 flex-1 overflow-y-auto overflow-x-hidden px-4 py-6 sm:px-10 sm:py-8'}>
          <div className={`flex flex-col gap-3 ${compact ? 'mb-4' : 'mb-6 sm:flex-row sm:items-center sm:justify-between'}`}>
            <h1 className={`flex items-center gap-2 font-bold text-warm-charcoal ${compact ? 'readable-text' : 'text-[20px]'}`}>
              Your conversations
              {loading && <CuteLoader size="sm" label="Loading conversations" />}
            </h1>
            <div className={`flex flex-col gap-2 ${compact ? '' : 'sm:flex-row'}`}>
              <button
                type="button"
                onClick={() => setNewMessage(true)}
                className="w-full shrink-0 rounded-xl bg-heart-pink px-4 py-2 text-sm font-bold text-white hover:bg-deep-rose focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-heart-pink sm:w-auto"
              >
                New message
              </button>
              {onCreateGroup && (
                <button
                  type="button"
                  onClick={() => { setGroupError(''); setNewGroup(true) }}
                  className="w-full shrink-0 rounded-xl border border-border px-4 py-2 text-sm font-bold text-warm-charcoal hover:bg-soft-blush focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-heart-pink sm:w-auto"
                >
                  New group
                </button>
              )}
              <button
                type="button"
                onClick={onAddUser}
                className="w-full shrink-0 rounded-xl border border-border px-4 py-2 text-sm font-bold text-warm-charcoal hover:bg-soft-blush focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-heart-pink sm:w-auto"
              >
                Add a user
              </button>
            </div>
          </div>
          <div className="space-y-4">
            {threads.map((thread) => {
              const last = messages
                .filter((message) => message.threadId === thread.id)
                .sort((a, b) => b.timestamp - a.timestamp)[0]
              const savedName = thread.name.trim()
              const label =
                thread.kind === 'group'
                  ? `#${savedName || thread.username}`
                  : !savedName || savedName.toLowerCase() === 'you'
                    ? `@${thread.username}`
                    : savedName
              const preview = last?.text?.trim()
              const previewText =
                !preview ||
                preview === "This message couldn't be read on this device." ||
                /^\s*\{[\s\S]*"iv"\s*:[\s\S]*"ciphertext"\s*:/.test(preview)
                  ? 'New message'
                  : preview
              const initial = label.charAt(0).toUpperCase() || '#'
              return (
                <button
                  key={thread.id}
                  type="button"
                  onClick={() => onOpenThread(thread.id)}
                  className={`flex w-full items-start gap-3 rounded-2xl text-left hover:bg-warm-cream focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-heart-pink ${compact ? 'px-3 py-3' : 'px-5 py-6'}`}
                >
                  <span
                    aria-hidden="true"
                    className={`flex shrink-0 items-center justify-center rounded-full bg-soft-blush font-bold text-pink-ink ${compact ? 'h-10 w-10 text-base' : 'h-14 w-14 text-lg'}`}
                  >
                    {initial}
                  </span>
                  <span className="min-w-0 flex-1 space-y-1">
                    <span className="block break-words text-base font-bold text-warm-charcoal">
                      {label}
                    </span>
                    <span className="readable-text block break-words text-soft-grey">
                      {thread.kind === 'group'
                        ? 'Private group'
                        : thread.username === 'everyone'
                          ? 'Everyone in HonDen'
                          : `@${thread.username}`}
                    </span>
                    <span className="preview-text mt-1 block text-soft-grey">
                      {previewText}
                    </span>
                  </span>
                </button>
              )
            })}
          </div>
        </section>

        {!compact && (
          <div className="shrink-0 border-t border-border px-4 py-4 sm:px-6">
            <p className="text-center text-sm text-soft-grey">
              Start a conversation with someone you care about.
            </p>
          </div>
        )}
      </div>

      {newMessage && (
        <div className="fixed inset-0 z-10 flex items-center justify-center bg-warm-charcoal/30 p-4">
          <div
            role="dialog"
            aria-modal="true"
            aria-labelledby="new-message-title"
            className="w-full max-w-sm rounded-2xl border border-border bg-white p-6 shadow-soft"
          >
            <h2 id="new-message-title" className="mb-3 text-xl font-bold">
              New message
            </h2>
            <p className="mb-4 text-base text-soft-grey">
              Start a conversation with someone you care about.
            </p>
            <input
              type="text"
              value={name}
              onChange={(event) => setName(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === 'Enter') start()
              }}
              aria-label="Username"
              placeholder="@username"
              className="mb-4 w-full rounded-2xl border border-border bg-white px-4 py-3 text-base text-warm-charcoal placeholder:text-soft-grey focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-heart-pink"
            />
            <div className="space-y-3">
              <button
                type="button"
                onClick={start}
                className="w-full rounded-xl bg-heart-pink px-6 py-3 text-base font-bold text-white hover:bg-deep-rose focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-heart-pink"
              >
                Add
              </button>
              <button
                type="button"
                onClick={() => setNewMessage(false)}
                className="w-full rounded-xl border border-border px-6 py-3 text-base font-bold text-deep-rose hover:bg-soft-blush focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-heart-pink"
              >
                Not now
              </button>
            </div>
          </div>
        </div>
      )}

      {newGroup && onCreateGroup && (
        <div className="fixed inset-0 z-10 flex items-center justify-center bg-warm-charcoal/30 p-4">
          <div role="dialog" aria-modal="true" aria-labelledby="new-group-title" className="w-full max-w-sm rounded-2xl border border-border bg-white p-6 shadow-soft">
            <h2 id="new-group-title" className="mb-2 text-xl font-bold">New group</h2>
            <p className="mb-4 text-base text-soft-grey">Start a little den with your people. Only the people you add can see it.</p>
            <input
              type="text"
              value={groupName}
              onChange={(event) => setGroupName(event.target.value)}
              aria-label="Group name"
              placeholder="Group name"
              className="mb-4 w-full rounded-2xl border border-border bg-white px-4 py-3 text-base text-warm-charcoal placeholder:text-soft-grey focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-heart-pink"
            />
            <p className="mb-2 text-sm font-semibold text-warm-charcoal">Add people you already chat with</p>
            <div className="mb-4 max-h-40 space-y-2 overflow-y-auto rounded-2xl border border-border p-3">
              {dmThreads.length === 0 ? (
                <p className="text-sm text-soft-grey">Add someone first, then you can make a group.</p>
              ) : (
                dmThreads.map((thread) => (
                  <label key={thread.id} className="flex items-center gap-3 text-sm text-warm-charcoal">
                    <input type="checkbox" checked={groupMembers.includes(thread.username)} onChange={() => toggleGroupMember(thread.username)} />
                    <span>@{thread.username}</span>
                  </label>
                ))
              )}
            </div>
            {groupError && <p className="mb-3 text-sm text-deep-rose">{groupError}</p>}
            <div className="space-y-3">
              <button type="button" onClick={() => void createGroup()} disabled={groupBusy} className="w-full rounded-xl bg-heart-pink px-6 py-3 text-base font-bold text-white hover:bg-deep-rose disabled:opacity-60 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-heart-pink">
                {groupBusy ? 'Creating...' : 'Create group'}
              </button>
              <button type="button" onClick={() => setNewGroup(false)} className="w-full rounded-xl border border-border px-6 py-3 text-base font-bold text-deep-rose hover:bg-soft-blush focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-heart-pink">
                Not now
              </button>
            </div>
          </div>
        </div>
      )}

      {honeyEggOpen && <HoneystringEgg onClose={() => setHoneyEggOpen(false)} />}
    </main>
  )
}
