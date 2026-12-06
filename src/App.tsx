import { useEffect, useRef, useState } from 'react'
import { invoke } from '@tauri-apps/api/core'
import { exit, onBackButtonPress } from '@tauri-apps/api/app'
import { listen } from '@tauri-apps/api/event'
import { Lock, Phone, Video } from 'lucide-react'
import CallScreens from './components/CallScreens'
import ConnectionPill from './components/ConnectionPill'
import MediaPicker from './components/MediaPicker'
import { ProfileModal, SecurityModal } from './components/Modals'
import Onboarding from './screens/Onboarding'
import EmptyChat from './screens/EmptyChat'
import AddUser from './screens/AddUser'
import Settings from './screens/Settings'
import HoneyMoments from './screens/HoneyMoments'
import { applyTheme, useSettings } from './hooks/useSettings'
import { useLayoutInfo } from './hooks/useLayoutInfo'
import { parseDeepLink } from './deepLink'
import { useTouchBounce } from './hooks/useTouchBounce'
import { useInstallPrompt } from './hooks/useInstallPrompt'
import { useScreenHistory, type Screen } from './hooks/useScreenHistory'
import {
  backupPrivateKey,
  createIdentity,
  decryptText,
  deriveSharedKey,
  encryptText,
  importPublicKey,
  randomId,
  restorePrivateKey,
  samePublicJwk,
  type EncryptedPayload,
  type Identity,
  type KeyBackup,
} from './crypto/e2ee'
import { currentInvite, inviteUrl, relayUrl, rotateInvite } from './net/invite'
import type { Invite } from './net/invite'
import { logToAndroid } from './net/androidLog'
import {
  AUDIO_BAD_TYPE_MESSAGE,
  AUDIO_TOO_BIG_MESSAGE,
  MAX_AUDIO_BYTES,
  OWN_KO_FI_URL,
  decodeMomentPayload,
  encodeMomentPayload,
  isArtistAudioFile,
  normalizeKoFiUrl,
  validateArtistPreset,
} from './net/artistShare'
import { optimisticLikeState } from './net/momentLikes'
import { momentDetail, momentDetailsFrom } from './net/momentPicker'
import {
  connectRelay,
  disconnectRelay,
  getChannelStatus,
  startChannel,
  subscribeChannel,
} from './transport/channel'
import type { ChannelStatus } from './transport/channel'
import { startMessageSocket, type MessageSocketController } from './transport/messageSocket'
import {
  advanceCursor,
  type Cursor,
  HEALTH_POLL_MS,
  WAKE_INTERVAL_MS,
} from './transport/reliability'
import {
  clearChatStorage,
  formatTime,
  isRealThreadName,
  loadChatBackup,
  loadOutbox,
  loadThreads,
  mergeChatMessages,
  normalizeUsername,
  removeOutbox,
  saveChatBackup,
  saveThreads,
  setChatStorageUser,
  subscribeStore,
  updateOutboxStatus,
  upsertOutbox,
} from './store/messages'
import type { OutboxMessage, Thread } from './store/messages'
import {
  TYPING_START_MS,
  TYPING_STOP_MS,
  pruneTyping,
  typingLabel,
  typingThreadId,
  updateTyping,
  type TypingMap,
} from './typing/indicator'
import {
  apiUrl,
  authHeaders,
  authenticatedWs,
  getSignalToken,
  isTauriRuntime,
  wakeServer,
  type CallKind,
  type SignalEvent,
} from './api/client'
import { callManager, type CallSnapshot } from './webrtc/callManager'
import { hiveCallManager, type HiveMediaSnapshot } from './webrtc/hiveCallManager'
import {
  dismissAndroidCallAlert,
  isAndroidPushRuntime,
  prepareAndroidPush,
  showAndroidCallAlert,
  showAndroidMessageAlert,
} from './net/androidNotifications'
import { registerFcmToken } from './net/fcm'
import { playNewMessage } from './sounds'
import type {
  AccountUser,
  ArtistAudio,
  ArtistPreset,
  ArtistSynth,
  ChatMessage,
  ConnectionDetail,
  ConnectionStatus,
  DeviceSession,
  GifResult,
  HoneyMoment,
  ProfilePatch,
} from './types'

type WireMessage = {
  id: string
  chatId: string
  sender: string
  text: string
  time: string
}

const fallbackUsername = 'sukar3tto'
let ownUsername = localStorage.getItem('honden.username') ?? fallbackUsername
setChatStorageUser(
  localStorage.getItem('honden.username') && getSignalToken() ? ownUsername : null,
)
const localPeople = [
  { name: 'You', username: ownUsername },
  { name: 'Someone', username: 'someone' },
]

const ecdh = { name: 'ECDH', namedCurve: 'P-256' } as const
const unreadableMessage = "This message couldn't be read on this device."
const keyMismatchMessage =
  'Log in again to restore your messages on this device. Your saved key was out of date.'
const genericKeyError = "We couldn't load your encryption key. Try logging in again."

class KeyMismatchError extends Error {
  constructor() {
    super(keyMismatchMessage)
    this.name = 'KeyMismatchError'
  }
}

const globalThreadId = '#honey-den'
const scienceThreadId = '#science-den'
const isGlobalThread = (id: string) => id === globalThreadId || id === scienceThreadId
const isGroupThreadId = (id: string) => /^group_[a-z0-9_-]{6,64}$/.test(id)
const isSharedThread = (id: string) => isGlobalThread(id) || isGroupThreadId(id)
const globalThread: Thread = {
  id: globalThreadId,
  name: globalThreadId,
  username: 'everyone',
  createdAt: 0,
}
const scienceThread: Thread = {
  id: scienceThreadId,
  name: scienceThreadId,
  username: 'everyone',
  createdAt: 0,
}
const globalNotice = 'Global chat — everyone in HonDen can see this, not private.'
const blockedGlobalKey = 'honden.global.blocked'

function loadBlockedGlobalSenders(): string[] {
  try {
    const raw = localStorage.getItem(blockedGlobalKey)
    if (!raw) return []
    const parsed: unknown = JSON.parse(raw)
    return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === 'string') : []
  } catch {
    return []
  }
}

function saveBlockedGlobalSenders(senders: string[]): void {
  localStorage.setItem(blockedGlobalKey, JSON.stringify(senders))
}

function parseEncrypted(text: string): EncryptedPayload | null {
  try {
    const value = JSON.parse(text) as Partial<EncryptedPayload>
    if (typeof value.iv === 'string' && typeof value.ciphertext === 'string') {
      return value as EncryptedPayload
    }
  } catch {
    return null
  }
  return null
}

function looksEncrypted(text: string): boolean {
  return parseEncrypted(text) !== null || /^\s*\{[\s\S]*"iv"\s*:[\s\S]*"ciphertext"\s*:/.test(text)
}

async function sharedKey(identity: Identity, username: string): Promise<CryptoKey | null> {
  try {
    const response = await fetch(apiUrl(`/api/users/${encodeURIComponent(username)}`))
    if (!response.ok) return null
    const data = (await response.json()) as { publicKey?: JsonWebKey; publicJwk?: JsonWebKey }
    const publicJwk = data.publicKey ?? data.publicJwk
    if (!publicJwk) return null
    const publicKey = await importPublicKey(publicJwk)
    return await deriveSharedKey(identity.privateKey, publicKey)
  } catch {
    return null
  }
}

async function decryptWireText(
  text: string,
  identity: Identity | null,
  sender: string,
  chatId: string,
): Promise<string> {
  if (!looksEncrypted(text)) return text
  const payload = parseEncrypted(text)
  if (!payload || !identity) return unreadableMessage
  const key = await sharedKey(identity, sender === ownUsername ? chatId : sender)
  if (!key) return unreadableMessage
  console.log('Decrypting with local private key', ownUsername)
  try {
    return await decryptText(payload, key)
  } catch {
    return unreadableMessage
  }
}

async function toChatMessage(message: WireMessage, identity: Identity | null): Promise<ChatMessage> {
  const timestamp = new Date(message.time).getTime()
  const sender = normalizeUsername(message.sender)
  let activeIdentity = identity
  if (!activeIdentity && !isSharedThread(message.chatId) && looksEncrypted(message.text)) {
    // A live DM can arrive before React publishes the identity that just loaded.
    const loaded = await loadIdentity(ownUsername).catch(() => null)
    activeIdentity = loaded?.identity ?? null
  }
  const text = await decryptWireText(message.text, activeIdentity, sender, message.chatId)
  const threadId =
    isSharedThread(message.chatId) ? message.chatId : sender === ownUsername ? message.chatId : sender
  return {
    id: message.id,
    threadId,
    senderId: `@${sender}`,
    from: sender === ownUsername ? 'me' : 'them',
    time: formatTime(timestamp),
    timestamp,
    text,
  }
}

type WireMoment = {
  id: string
  chatId: string
  sender: string
  text: string
  time: string
  isArtist?: boolean
  likeCount?: number
  likedByMe?: boolean
}

async function toHoneyMoment(message: WireMoment, identity: Identity | null): Promise<HoneyMoment | null> {
  const sender = normalizeUsername(message.sender)
  let activeIdentity = identity
  if (!activeIdentity && !isSharedThread(message.chatId) && looksEncrypted(message.text)) {
    const loaded = await loadIdentity(ownUsername).catch(() => null)
    activeIdentity = loaded?.identity ?? null
  }
  const text = await decryptWireText(message.text, activeIdentity, sender, message.chatId)
  const decoded = decodeMomentPayload(text)
  if (!decoded) return null
  return {
    id: message.id,
    threadId: message.chatId,
    sender,
    createdAt: message.time,
    description: decoded.description,
    mediaKind: decoded.mediaKind,
    mediaDataUrl: decoded.mediaDataUrl,
    artist: decoded.artist,
    koFiUrl: sender === ownUsername ? OWN_KO_FI_URL : await fetchKoFiUrl(sender),
    heartedByMe: message.likedByMe === true,
    likeCount: message.likeCount ?? 0,
  }
}

async function loadChatsFromServer(): Promise<Thread[]> {
  const response = await fetch(apiUrl('/api/chats'), { headers: authHeaders() })
  if (!response.ok) throw new Error('chat load failed')
  const data = (await response.json()) as { username?: unknown; createdAt?: unknown }[]
  if (!Array.isArray(data)) return []
  return data
    .filter(
      (item): item is { username: string; createdAt: number } =>
        typeof item?.username === 'string' && isRealThreadName(item.username),
    )
    .map((item) => ({
      id: item.username,
      name: item.username,
      username: item.username,
      createdAt: typeof item.createdAt === 'number' ? item.createdAt : Date.now(),
    }))
}

async function fetchHiveRoom(groupId: string, token: string | null): Promise<any | null> {
  try {
    const tok = token ?? getSignalToken()
      const res = await fetch(apiUrl(`/api/hive/${encodeURIComponent(groupId)}`), { headers: tok ? { Authorization: `Bearer ${tok}` } : {} })
    if (!res.ok) return null
    const data = await res.json().catch(() => ({} as any))
    return (data as any).room ?? null
  } catch { return null }
}

async function loadGroupsFromServer(): Promise<Thread[]> {
  const response = await fetch(apiUrl('/api/groups'), { headers: authHeaders() })
  if (!response.ok) throw new Error('group load failed')
  const data = (await response.json()) as Array<{ id?: unknown; name?: unknown; creator?: unknown; members?: unknown; createdAt?: unknown }>
  if (!Array.isArray(data)) return []
  return data
    .filter((item) => typeof item?.id === 'string' && typeof item?.name === 'string')
    .map((item) => ({
      id: String(item.id),
      name: String(item.name),
      username: String(item.name),
      createdAt: Date.parse(String(item.createdAt ?? '')) || Date.now(),
      kind: 'group' as const,
      creator: typeof item.creator === 'string' ? item.creator : undefined,
      members: Array.isArray(item.members) ? item.members.filter((m): m is string => typeof m === 'string') : [],
    }))
}

async function lookupAccount(username: string): Promise<string | null> {
  try {
    const response = await fetch(apiUrl(`/api/users/${encodeURIComponent(username)}`))
    if (!response.ok) return null
    const data = (await response.json()) as { username?: unknown }
    return typeof data.username === 'string' ? normalizeUsername(data.username) || null : null
  } catch {
    return null
  }
}

const koFiUrlByUser = new Map<string, string | null>()

async function fetchKoFiUrl(username: string): Promise<string | null> {
  if (!username) return null
  if (koFiUrlByUser.has(username)) return koFiUrlByUser.get(username) ?? null
  try {
    const response = await fetch(apiUrl(`/api/users/${encodeURIComponent(username)}`))
    if (!response.ok) {
      koFiUrlByUser.set(username, null)
      return null
    }
    const data = (await response.json()) as { koFiUrl?: unknown }
    const url = normalizeKoFiUrl(data.koFiUrl)
    koFiUrlByUser.set(username, url)
    return url
  } catch {
    return null
  }
}

/** `undefined` means the server could not be checked; `null` means no key is stored yet. */
async function fetchPublicJwk(username: string): Promise<JsonWebKey | null | undefined> {
  try {
    const response = await fetch(apiUrl(`/api/users/${encodeURIComponent(username)}`))
    if (!response.ok) return undefined
    const data = (await response.json()) as { publicKey?: JsonWebKey; publicJwk?: JsonWebKey }
    return data.publicJwk ?? data.publicKey ?? null
  } catch {
    return undefined
  }
}

function outboxToChatMessage(item: OutboxMessage): ChatMessage {
  const timestamp = new Date(item.time).getTime()
  return {
    id: item.id,
    threadId: item.threadId,
    senderId: `@${item.sender}`,
    from: 'me',
    time: formatTime(timestamp),
    timestamp,
    text: item.plain,
    kind: item.kind ?? 'text',
    gifUrl: item.gifUrl,
    status: item.status,
  }
}

async function fetchKeyBackup(): Promise<KeyBackup | null> {
  try {
    const response = await fetch(apiUrl('/api/key-backup'), { headers: authHeaders() })
    if (!response.ok) return null
    const data = (await response.json()) as { backup?: unknown }
    return data.backup && typeof data.backup === 'object' ? (data.backup as KeyBackup) : null
  } catch {
    return null
  }
}

async function saveKeyBackup(backup: KeyBackup): Promise<void> {
  try {
    await fetch(apiUrl('/api/key-backup'), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...authHeaders() },
      body: JSON.stringify({ backup }),
    })
  } catch {
    // Backup is best-effort; the local key still works on this device.
  }
}

async function identityFromPrivateJwk(privateJwk: JsonWebKey): Promise<Identity> {
  const privateKey = await crypto.subtle.importKey('jwk', privateJwk, ecdh, true, ['deriveBits'])
  const publicJwk: JsonWebKey = { ...privateJwk }
  delete publicJwk.d
  const publicKey = await importPublicKey(publicJwk)
  return { privateKey, publicKey, publicJwk }
}

type LoadedIdentity = { identity: Identity; fromBackup: boolean; fromPassword: boolean }

async function loadIdentity(username: string, password?: string): Promise<LoadedIdentity> {
  const key = `honden.identity.${username}`
  const serverJwk = await fetchPublicJwk(username)
  let backupUnusable = false
  if (password) {
    const backup = await fetchKeyBackup()
    if (backup) {
      const privateJwk = await restorePrivateKey(backup, password)
      if (privateJwk) {
        try {
          const identity = await identityFromPrivateJwk(privateJwk)
          localStorage.setItem(
            key,
            JSON.stringify({ privateJwk, publicJwk: identity.publicJwk }),
          )
          console.log('Identity restored from account backup', username)
          return { identity, fromBackup: true, fromPassword: false }
        } catch {}
      } else {
        // A password reset leaves the old backup wrapped with the old password.
        backupUnusable = true
      }
    }
  }
  const raw = localStorage.getItem(key)
  if (raw) {
    try {
      const saved = JSON.parse(raw) as { privateJwk: JsonWebKey; publicJwk: JsonWebKey }
      const identity = await identityFromPrivateJwk(saved.privateJwk)
      // The stored public half must belong to the stored private half; otherwise
      // DMs are encrypted with a key nobody else can reproduce.
      if (!samePublicJwk(identity.publicJwk, saved.publicJwk)) {
        logToAndroid('HonDen identity mismatch: local pair present yes, matches no')
        throw new KeyMismatchError()
      }
      if (serverJwk && !samePublicJwk(saved.publicJwk, serverJwk)) {
        logToAndroid('HonDen identity mismatch: server key present yes, local matches server no')
        throw new KeyMismatchError()
      }
      if (backupUnusable) {
        logToAndroid('HonDen identity mismatch: backup usable no')
        throw new KeyMismatchError()
      }
      console.log('Key loaded', username)
      return { identity, fromBackup: false, fromPassword: false }
    } catch (error) {
      // Only a password-backed login may replace a stale or mismatched key.
      if (error instanceof KeyMismatchError && !password) throw error
    }
  }
  if (serverJwk && !password) throw new KeyMismatchError()
  const identity = await createIdentity()
  const privateJwk = await crypto.subtle.exportKey('jwk', identity.privateKey)
  localStorage.setItem(key, JSON.stringify({ privateJwk, publicJwk: identity.publicJwk }))
  console.log('Key created', username)
  return { identity, fromBackup: false, fromPassword: Boolean(password) }
}

async function ensureKeyBackup(identity: Identity, password?: string): Promise<void> {
  if (!password) return
  try {
    const privateJwk = await crypto.subtle.exportKey('jwk', identity.privateKey)
    await saveKeyBackup(await backupPrivateKey(privateJwk, password))
  } catch {
    // Never block sign-in on a backup failure.
  }
}

async function publishKey(
  username: string,
  identity: Identity,
  fromBackup = false,
  fromPassword = false,
) {
  try {
    const response = await fetch(apiUrl('/api/public-key'), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...authHeaders() },
      body: JSON.stringify({ username, publicJwk: identity.publicJwk, fromBackup, fromPassword }),
    })
    if (!response.ok) {
      console.error('Public key upload failed', username, response.status)
      return
    }
    console.log('Public key uploaded', username)
  } catch (error) {
    console.error('Public key upload failed', username, error)
  }
}

const defaultUser: AccountUser = {
  id: 'local-user',
  username: ownUsername,
  email: '',
  displayName: 'You',
  bio: '',
  status: 'online',
  avatarColor: '#FF6B9D',
  avatarUrl: null,
  koFiUrl: null,
  createdAt: new Date(0).toISOString(),
}

function loadAccount(): AccountUser {
  try {
    const raw = localStorage.getItem('honden.user')
    if (raw) return { ...defaultUser, ...(JSON.parse(raw) as Partial<AccountUser>) }
  } catch {
    return defaultUser
  }
  return defaultUser
}

function loadDevices(): DeviceSession[] {
  try {
    const raw = localStorage.getItem('honden.devices')
    if (raw) return JSON.parse(raw) as DeviceSession[]
  } catch {
    return []
  }
  const now = new Date().toISOString()
  return [
    {
      id: '11111111-1111-4111-8111-111111111111',
      deviceId: 'web-local-session',
      platform: 'This browser',
      lastSeen: now,
      createdAt: now,
    },
  ]
}

function UserAvatarButton({
  user,
  onProfile,
  className = '',
}: {
  user: AccountUser
  onProfile: () => void
  className?: string
}) {
  return (
    <button
      type="button"
      onClick={onProfile}
      aria-label="Edit profile"
      className={`relative flex shrink-0 items-center justify-center rounded-xl border border-border text-xs font-bold text-warm-charcoal ${className}`}
      style={{ backgroundColor: user.avatarColor }}
    >
      {user.displayName.slice(0, 2).toUpperCase()}
      <span
        className={`absolute -bottom-0.5 -right-0.5 h-2.5 w-2.5 rounded-full border border-white ${
          user.status === 'online'
            ? 'bg-leaf-green'
            : user.status === 'dnd'
              ? 'bg-warm-amber'
              : 'bg-soft-grey'
        }`}
      />
    </button>
  )
}

function UserChip({
  user,
  onProfile,
  onSecurity,
}: {
  user: AccountUser
  onProfile: () => void
  onSecurity: () => void
}) {
  return (
    <div className="flex items-center gap-2">
      <UserAvatarButton user={user} onProfile={onProfile} className="h-9 w-9" />
      <button
        type="button"
        onClick={onSecurity}
        aria-label="Security and sessions"
        className="h-9 w-9 rounded-xl border border-border bg-white text-warm-charcoal transition hover:bg-warm-cream"
      >
        ⚙
      </button>
    </div>
  )
}

const inviteToken =
  typeof window !== 'undefined'
    ? /^\/join\/([^/]+)\/?$/.exec(window.location.pathname)?.[1]
    : undefined
const deepLink = parseDeepLink(typeof window === 'undefined' ? '' : window.location.search)

export default function App() {
  const initialScreen: Screen = inviteToken
    ? 'invite'
    : localStorage.getItem('honden.username') && getSignalToken()
      ? 'chats'
      : 'onboarding'
  const { screen, momentForm, navigate, resetRoot, setMomentFormOpen, goBack } =
    useScreenHistory(initialScreen)
  const { settings, update } = useSettings()
  useEffect(() => {
    applyTheme(settings.theme)
  }, [settings.theme])
  const layout = useLayoutInfo()
  const [detailsOpen, setDetailsOpen] = useState(false)
  const [threads, setThreads] = useState<Thread[]>(loadThreads)
  const [chatsLoading, setChatsLoading] = useState(false)
  const [messages, setMessages] = useState<ChatMessage[]>(loadChatBackup)
  const [blockedGlobalSenders, setBlockedGlobalSenders] = useState<string[]>(loadBlockedGlobalSenders)
  const [invite, setInvite] = useState<Invite>(currentInvite)
  const [activeThreadId, setActiveThreadId] = useState('')
  const [status, setStatus] = useState<ChannelStatus>(getChannelStatus)
  const [connection, setConnection] = useState<ConnectionStatus>('connecting')
  const [connectionDetail, setConnectionDetail] = useState<ConnectionDetail | undefined>()
  const [call, setCall] = useState<CallSnapshot>(() => callManager.snapshot())

  const [hiveRoom, setHiveRoom] = useState<any | null>(null)
  const [hiveBusy, setHiveBusy] = useState(false)
  const [hiveNotice, setHiveNotice] = useState('')
  const [hiveMedia, setHiveMedia] = useState<HiveMediaSnapshot>({ active: false, muted: true, localStream: null, remoteStreams: [], error: '' })
  useEffect(() => hiveCallManager.subscribe(setHiveMedia), [])
  const [hiveManualFocus, setHiveManualFocus] = useState<{type:'person';username:string}|{type:'subject'}|null>(null)
  const [hiveSubject, setHiveSubject] = useState<{kind:'paper'|'song'|'picture'|'note'; label:string} | null>(null)
  const [hiveSubjectDraft, setHiveSubjectDraft] = useState('')
  const [hiveShowSubject, setHiveShowSubject] = useState(false)
  const [hiveLastSpeaker, setHiveLastSpeaker] = useState('')



  async function hiveAction(groupId: string, action: 'start'|'join'|'leave'|'buzz'|'pass'|'end') {
    setHiveBusy(true)
    setHiveNotice('')
    try {
      const res = await fetch(apiUrl(`/api/hive/${encodeURIComponent(groupId)}/${action}`), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...authHeaders() },
        body: '{}',
      })
      const data = await res.json().catch(() => ({} as any))
      if (!res.ok) { setHiveNotice((data as any).error || "We couldn't do that right now."); return }
      if (action === 'leave' || action === 'end') {
        // ended/left locally; server also broadcasts hive:ended/state
        if (action === 'end' || action === 'leave') setHiveRoom(null)
      } else if ((data as any).room) {
        setHiveRoom((data as any).room)
      } else {
        setHiveRoom(await fetchHiveRoom(groupId, authToken ?? null))
      }
    } catch {
      setHiveNotice("We couldn't reach the Hive Call right now.")
    } finally {
      setHiveBusy(false)
    }
  }


  const [draft, setDraft] = useState('')
  const [hasNewMoment, setHasNewMoment] = useState(false)
  const [moments, setMoments] = useState<HoneyMoment[]>([])


  const [typingByThread, setTypingByThread] = useState<TypingMap>({})
  const [pickerOpen, setPickerOpen] = useState(false)
  const composerRef = useRef<HTMLInputElement>(null)
  const typingStartTimer = useRef<number | undefined>(undefined)
  const typingStopTimer = useRef<number | undefined>(undefined)
  const typingActive = useRef(false)
  const flushingOutbox = useRef(false)
  const syncCursorRef = useRef<Cursor | null>(null)
  const syncAllRef = useRef<() => Promise<void>>(async () => undefined)
  const socketRef = useRef<MessageSocketController | null>(null)
  const deepLinkHandled = useRef('')
  const [nativeDeepLink, setNativeDeepLink] = useState(deepLink)
  const pushFlagsRef = useRef({
    call: settings.callNotifications,
    message: settings.gentleNotifications,
  })
  const previousCallStateRef = useRef(call.state)
  const [user, setUser] = useState<AccountUser>(loadAccount)
  const [username, setUsername] = useState(ownUsername)
  const [identity, setIdentity] = useState<Identity | null>(null)
  const identityRef = useRef<Identity | null>(null)
  const [devices, setDevices] = useState<DeviceSession[]>(loadDevices)
  const [modal, setModal] = useState<'profile' | 'security' | null>(null)
  const [offline, setOffline] = useState(false)
  const [notice, setNotice] = useState('')
  const [callFeelingToast, setCallFeelingToast] = useState('')
  const [callMinimized, setCallMinimized] = useState(false)
  const [exitToast, setExitToast] = useState(false)
  const exitArmedRef = useRef(false)
  const exitTimerRef = useRef<number | undefined>(undefined)
  const callFeelingTimer = useRef<number | undefined>(undefined)
  const offlineTimer = useRef<number | undefined>(undefined)
  const authToken = getSignalToken()
  const [longPressedId, setLongPressedId] = useState('')
  const longPressTimer = useRef<number | undefined>(undefined)
  const longPressClearTimer = useRef<number | undefined>(undefined)
  const messageBounce = useTouchBounce()
  const installPrompt = useInstallPrompt()
  const activeTypingLabel = typingLabel(typingByThread[activeThreadId] ?? [])

  useEffect(() => {
    logToAndroid(
      `HonDen auth token loaded: ${authToken ? 'yes' : 'no'}, at ${new Date().toISOString()}`,
    )
  }, [authToken])

  useEffect(() => {
    if (call.state === 'idle') setCallMinimized(false)
  }, [call.state])

  useEffect(() => {
    const closeModalOnBack = () => setModal(null)
    window.addEventListener('popstate', closeModalOnBack)
    return () => window.removeEventListener('popstate', closeModalOnBack)
  }, [])

  const backHandlerRef = useRef<() => void>(() => {})
  backHandlerRef.current = () => {
    if (modal) {
      setModal(null)
      return
    }
    if (call.state !== 'idle' && !callMinimized) {
      setCallMinimized(true)
      return
    }
    if (goBack()) return
    if (exitArmedRef.current) {
      void exit(0)
      return
    }
    exitArmedRef.current = true
    setExitToast(true)
    if (exitTimerRef.current !== undefined) window.clearTimeout(exitTimerRef.current)
    exitTimerRef.current = window.setTimeout(() => {
      exitArmedRef.current = false
      setExitToast(false)
    }, 2000)
  }

  // Android button, hardware key, and gesture swipe-in-from-edge all arrive here.
  useEffect(() => {
    if (!isTauriRuntime()) return
    let disposed = false
    let unregister: (() => void) | undefined
    void onBackButtonPress(() => backHandlerRef.current())
      .then((listener) => {
        if (disposed) void listener.unregister()
        else unregister = () => void listener.unregister()
      })
      .catch(() => undefined)
    return () => {
      disposed = true
      unregister?.()
      if (exitTimerRef.current !== undefined) window.clearTimeout(exitTimerRef.current)
    }
  }, [])

  function scheduleOffline() {
    if (offlineTimer.current !== undefined) return
    offlineTimer.current = window.setTimeout(() => {
      offlineTimer.current = undefined
      setOffline(true)
    }, 3000)
  }

  function clearOffline() {
    if (offlineTimer.current !== undefined) {
      window.clearTimeout(offlineTimer.current)
      offlineTimer.current = undefined
    }
    setOffline(false)
  }

  useEffect(() => {
    const node = messageBounce.ref.current
    if (node) node.scrollTo({ top: node.scrollHeight, behavior: 'smooth' })
  }, [messages.length, activeThreadId, activeTypingLabel, messageBounce.ref])

  // A peer can close the app before sending "stopped"; expire on our side too.
  useEffect(() => {
    const timer = window.setInterval(() => {
      setTypingByThread((current) => pruneTyping(current))
    }, 1000)
    return () => window.clearInterval(timer)
  }, [])

  useEffect(() => () => stopTyping(activeThreadId), [activeThreadId])

  useEffect(() => {
    if (!activeThreadId || !isGroupThreadId(activeThreadId)) { setHiveRoom(null); setHiveNotice(''); return }
    let cancelled = false
    void (async () => {
      const room = await fetchHiveRoom(activeThreadId, authToken ?? null)
      if (!cancelled) setHiveRoom(room)
    })()
    return () => { cancelled = true }
  }, [activeThreadId, authToken])

  useEffect(() => {
    const room = hiveRoom
    const inRoom = room && Array.isArray(room.participants) && room.participants.some((p: any) => p.username === ownUsername)
    if (!inRoom || !room?.groupId || !room?.callId) {
      void hiveCallManager.leave(false)
      return
    }
    const me = room.participants.find((p: any) => p.username === ownUsername)
    const wantMic = Boolean(me?.handUp) // buzz in = speak; listener = no mic
    const participants = room.participants.map((p: any) => p.username).filter(Boolean)
    void hiveCallManager.sync({ groupId: room.groupId, callId: room.callId, me: ownUsername, participants, wantMic })
  }, [hiveRoom, ownUsername])

  // Local-only "who is talking" hint: when someone buzzes in / becomes speaker, make them focus.
  useEffect(() => {
    if (!hiveRoom?.participants) return
    const speaker = [...hiveRoom.participants].find((p: any) => p.handUp && p.role === 'speaker')?.username
      || [...hiveRoom.participants].find((p: any) => p.handUp)?.username
    if (speaker && speaker !== hiveLastSpeaker) {
      setHiveLastSpeaker(speaker)
      setHiveManualFocus(null) // auto-focus on the new speaker
    }
  }, [hiveRoom, hiveLastSpeaker])



  useEffect(() => {
    void startChannel().then(() => setStatus(getChannelStatus()))
  }, [])

  useEffect(() => {
    if (!authToken) return
    let active = true
    void loadIdentity(username)
      .then(async ({ identity: loaded, fromBackup }) => {
        if (!active) return
        setIdentity(loaded)
        await publishKey(username, loaded, fromBackup)
      })
      .catch((error: unknown) => {
        if (!active) return
        if (error instanceof KeyMismatchError) {
          // Valid-login case: keep fresh token, log reason, let socket connect.
          // Do not sign out or clear token; encryption may be unavailable until
          // user re-authenticates with password.
          logToAndroid('HonDen identity mismatch during startup load: yes')
          setNotice(error.message)
          return
        }
        setNotice(genericKeyError)
      })
    return () => {
      active = false
    }
  }, [authToken, username])

  useEffect(() => {
    localStorage.setItem('honden.user', JSON.stringify(user))
  }, [user])

  useEffect(() => {
    localStorage.setItem('honden.devices', JSON.stringify(devices))
  }, [devices])

  useEffect(() => {
    identityRef.current = identity
  }, [identity])

  useEffect(() => {
    saveChatBackup(messages)
  }, [messages])

  useEffect(() => {
    const queued = loadOutbox().map(outboxToChatMessage)
    if (queued.length > 0) setMessages((current) => mergeChatMessages(current, queued))
    void flushOutbox()
  }, [])

  useEffect(() => {
    const goOnline = () => {
      clearOffline()
      // The socket owns the pill status; forcing 'connecting' here can leave it
      // stuck when the handshake is already failing or has just recovered.
      void flushOutbox()
    }
    const goOffline = () => {
      scheduleOffline()
      setConnection('disconnected')
    }
    window.addEventListener('online', goOnline)
    window.addEventListener('offline', goOffline)
    return () => {
    window.removeEventListener('online', goOnline)
    window.removeEventListener('offline', goOffline)
      if (offlineTimer.current !== undefined) window.clearTimeout(offlineTimer.current)
    }
  }, [])

  useEffect(() => {
    const ping = () => {
      void wakeServer().then((ok) => {
        if (ok) clearOffline()
      })
    }
    ping()
    // Render Free suspends after 15 minutes idle; keep it warm before that.
    const timer = window.setInterval(ping, WAKE_INTERVAL_MS)
    return () => window.clearInterval(timer)
  }, [])

  useEffect(() => subscribeChannel(() => setStatus(getChannelStatus())), [])

  useEffect(() => subscribeStore(() => setThreads(loadThreads())), [])

  useEffect(() => {
    if (!authToken) return
    let active = true
    setChatStorageUser(username)
    syncCursorRef.current = null
    setThreads([])
    setMessages([])
    setActiveThreadId('')
    setBlockedGlobalSenders([])
    setChatsLoading(true)
    void loadChatsFromServer()
      .then((chats) => {
        if (!active) return
        saveThreads(chats)
        setThreads(chats)
      })
      .catch(() => undefined)
      .finally(() => {
        if (active) setChatsLoading(false)
      })
    return () => {
      active = false
    }
  }, [authToken, username])

  useEffect(() => {
    if (!authToken) return
    const link = nativeDeepLink
    const target = link.chatId || link.callFrom
    if (!target) return
    const key = `${target}|${link.callId}|${link.callAction}|${link.callBack}`
    if (deepLinkHandled.current === key) return
    deepLinkHandled.current = key
    if (threads.some((thread) => thread.id === target)) {
      openThread(target)
    } else {
      void addByUsername(target).then((added) => {
        if (added) openThread(target)
      })
    }
    if (link.callFrom && (link.callAction === 'callback' || link.callBack)) {
      void callManager.startOutgoing(link.callFrom, 'voice', `@${link.callFrom}`)
      return
    }
    // Tapping the notification body only opens the call screen; it must never
    // silently accept (and possibly enable the camera) on the user's behalf.
    if (link.callFrom && link.callId && link.callAction !== 'open') {
      const action = link.callAction === 'decline' ? 'decline' : 'accept'
      window.dispatchEvent(
        new MessageEvent('message', {
          data: {
            type: 'honden:call-action',
            action,
            callId: link.callId,
            sender: link.callFrom,
            senderName: link.callFrom,
            kind: link.callKind ?? 'voice',
          },
        }),
      )
    }
  }, [authToken, threads, nativeDeepLink])

  useEffect(() => {
    syncAllRef.current = syncAll
  }, [authToken, identity])

  useEffect(() => {
    const unsubscribe = callManager.subscribe(setCall)
    return () => {
      unsubscribe()
      window.clearTimeout(callFeelingTimer.current)
      callManager.dispose()
    }
  }, [])

  // A voice/video call takes over the speaker: stop Artist Honey playback.
  useEffect(() => {
    if (call.state === 'idle' || call.state === 'ended') return
    document.querySelectorAll('audio').forEach((node) => node.pause())
  }, [call.state])

  useEffect(() => {
    pushFlagsRef.current = {
      call: settings.callNotifications,
      message: settings.gentleNotifications,
    }
  }, [settings.callNotifications, settings.gentleNotifications])

  useEffect(() => {
    if (!authToken) return
    void prepareAndroidPush().catch(() => undefined)
  }, [authToken])

  useEffect(() => {
    if (!isTauriRuntime()) return
    let active = true
    const apply = (url: string | undefined) => {
      if (!active || !url) return
      try {
        setNativeDeepLink(parseDeepLink(new URL(url).search))
      } catch {
        // Ignore malformed deep links; never switch call state on bad input.
      }
    }
    void invoke<string[] | null>('plugin:deep-link|get_current')
      .then((urls) => apply(urls?.[0]))
      .catch(() => undefined)
    let unlisten: (() => void) | undefined
    void listen<string[]>('deep-link://new-url', (event) => apply(event.payload?.[0]))
      .then((stop) => {
        if (active) unlisten = stop
        else stop()
      })
      .catch(() => undefined)
    return () => {
      active = false
      unlisten?.()
    }
  }, [])

  useEffect(() => {
    if (!authToken) return
    void registerFcmToken()
  }, [authToken])

  useEffect(() => {
    if (previousCallStateRef.current === 'incoming' && call.state !== 'incoming') {
      void dismissAndroidCallAlert(call.callId)
    }
    previousCallStateRef.current = call.state
  }, [call.callId, call.state])

  const authedScreen = screen !== 'onboarding' && screen !== 'invite'

  useEffect(() => {
    if (!authedScreen) return
    if (!authToken) {
      // Token missing on an authenticated screen: don't count as a connect retry.
      // If the user was previously signed in, show login clearly instead of a
      // fake connection failure.
      logToAndroid(
        `HonDen socket start: authToken present no, at ${new Date().toISOString()}`,
      )
      logToAndroid('HonDen waiting for auth token')
      signOut('Log in again to reconnect.', 'socket:no-auth-token')
      return
    }
    logToAndroid(
      `HonDen socket start: authToken present yes, at ${new Date().toISOString()}`,
    )
    logToAndroid('HonDen socket starting')
    const controller = startMessageSocket(authenticatedWs('/ws'), {
      onStatus: (next, detail) => {
        setConnection(next)
        setConnectionDetail(detail)
        if (next === 'connecting' || next === 'reconnecting' || next === 'syncing' || next === 'live') {
          clearOffline()
        }
        if (next === 'live') {
          void flushOutbox()
          void refreshThreads()
        }
        if (next === 'disconnected') callManager.notifySignalingClosed()
        // A sleeping Render instance needs an HTTP request to wake up.
        if (next === 'waking' || next === 'unreachable') void wakeServer()
      },
      onSync: () => syncAllRef.current(),
      onFrame: (frame) => {
        if (frame.type === 'message' && frame.message) {
          const wire = frame.message as WireMessage
          const sender = normalizeUsername(wire.sender ?? '')
          const messageThreadId = isGlobalThread(wire.chatId)
            ? wire.chatId
            : sender === ownUsername
              ? wire.chatId
              : sender
          // The delivered message ends the typing line without waiting for a timer.
          setTypingByThread((current) => updateTyping(current, messageThreadId, sender, false))
          if (wire.id && wire.time) {
            syncCursorRef.current = advanceCursor(syncCursorRef.current, {
              time: wire.time,
              id: wire.id,
            })
          }
          // Sound is cosmetic; a WebView audio error must not drop the frame.
          if (wire.sender !== ownUsername) {
            try {
              playNewMessage()
            } catch {
              // Ignore audio failures.
            }
            void showAndroidMessageAlert(
              { chatId: wire.chatId, sender: wire.sender },
              pushFlagsRef.current.message,
            )
          }
          void toChatMessage(wire, identityRef.current)
            .then((chat) => {
              setMessages((current) => mergeChatMessages(current, [chat]))
              // A first message can arrive before /api/chats knows the thread.
              // Add it now so the conversation is visible without a reload.
              if (!isGlobalThread(chat.threadId)) {
                setThreads((current) =>
                  current.some((thread) => thread.id === chat.threadId)
                    ? current
                    : [
                        ...current,
                        {
                          id: chat.threadId,
                          name: chat.threadId,
                          username: chat.threadId,
                          createdAt: Date.now(),
                        },
                      ],
                )
              }
            })
            .catch((error: unknown) => {
              console.warn('[message] live message failed', error)
            })
        }
        if (frame.type === 'typing') {
          const sender = normalizeUsername(
            typeof frame.userId === 'string' ? frame.userId : '',
          )
          const chatId = typeof frame.chatId === 'string' ? frame.chatId : ''
          if (sender && sender !== ownUsername && chatId && frame.isTyping !== undefined) {
            const threadId = isSharedThread(chatId)
              ? chatId
              : typingThreadId(chatId, sender, ownUsername, globalThreadId)
            setTypingByThread((current) =>
              updateTyping(current, threadId, sender, frame.isTyping === true),
            )
          }
        }
        if (frame.type === 'delete' && frame.id) {
          setMessages((current) => current.filter((item) => item.id !== frame.id))
        }
        if (frame.type === 'hive:state' && (frame as any).room) {
          const room = (frame as any).room
          if (room && typeof room.groupId === 'string') {
            setHiveRoom((current: any) => (activeThreadId === room.groupId || current?.groupId === room.groupId ? room : current))
          }
        }
        if (frame.type === 'hive:ended') {
          const gid = typeof (frame as any).groupId === 'string' ? (frame as any).groupId : ''
          setHiveRoom((current: any) => (current?.groupId === gid ? null : current))
          void hiveCallManager.leave(false)
        }
        if (typeof frame.type === 'string' && frame.type.startsWith('hive:') && frame.type !== 'hive:state' && frame.type !== 'hive:ended') {
          void hiveCallManager.handleSignal(frame)
        }
        if (frame.type === 'moment' && frame.moment) {
          const wire = frame.moment as WireMoment
          void toHoneyMoment(wire, identityRef.current).then((moment) => {
            if (!moment) return
            setMoments((current) => {
              return [...current.filter((item) => item.id !== moment.id), moment].sort(
                (a, b) => b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id),
              )
            })
            if (moment.sender !== ownUsername && screen !== 'moments') setHasNewMoment(true)
          })
        }
        if (frame.type === 'moment-delete' && typeof frame.id === 'string') {
          setMoments((current) => current.filter((item) => item.id !== frame.id))
        }
        if (typeof frame.type === 'string' && frame.type.startsWith('call:')) {
          const event = frame as unknown as SignalEvent
          switch (event.type) {
            case 'call:invite':
              callManager.handleInvite(event)
              // Native FCM owns the lock-screen call UI on Android; the old
              // Web Push alert would duplicate it.
              if (!isAndroidPushRuntime()) {
                void showAndroidCallAlert(
                  {
                    callId: event.callId ?? '',
                    sender: event.from ?? '',
                    senderName: event.peerName ?? '',
                    kind: event.kind ?? 'voice',
                  },
                  pushFlagsRef.current.call,
                )
              }
              break
            case 'call:accept':
              void callManager.handleAccept(event)
              break
            case 'call:reject':
              callManager.handleHangup(event)
              break
            case 'call:offer':
              void callManager.handleOffer(event)
              break
            case 'call:answer':
              void callManager.handleAnswer(event)
              break
            case 'call:ice':
              void callManager.handleIce(event)
              break
            case 'call:retry':
              void callManager.handleRetry(event)
              break
            case 'call:feeling': {
              const active = callManager.snapshot()
              if (active.state !== 'connected' || event.callId !== active.callId) break
              if (!event.feeling) break
              const name = active.peerName || (event.from ? `@${event.from}` : 'They')
              const copy =
                event.feeling === 'need a hug' ? 'could use a hug' : `feeling ${event.feeling}`
              setCallFeelingToast(`${name} ${copy}`)
              window.clearTimeout(callFeelingTimer.current)
              callFeelingTimer.current = window.setTimeout(() => setCallFeelingToast(''), 4000)
              break
            }
            case 'call:hangup':
              callManager.handleHangup(event)
              break
            default:
              break
          }
        }
      },
    }, {
      healthPollMs: HEALTH_POLL_MS,
      probeServer: () => wakeServer(),
      onLog: logToAndroid,
    })
    callManager.setSignalingSender((event) =>
      controller.send({ ...event, peerName: `@${ownUsername}` }),
    )
    hiveCallManager.setSender((event) => controller.send({ ...event, peerName: `@${ownUsername}` }))
    socketRef.current = controller
    return () => {
      socketRef.current = null
      controller.close()
    }
  }, [authToken, identity, authedScreen])

  // The initial /api/chats call can fail while Render is asleep. Retry as soon
  // as the socket is live so DMs/groups appear without a reload.
  async function refreshThreads() {
    try {
      const [chats, groupThreads] = await Promise.all([loadChatsFromServer(), loadGroupsFromServer()])
      setThreads((current) => {
        const byId = new Map(current.map((thread) => [thread.id, thread]))
        // remove groups no longer present for this user
        for (const existing of current) {
          if (existing.kind === 'group' && !groupThreads.some((g) => g.id === existing.id)) byId.delete(existing.id)
        }
        for (const thread of chats) byId.set(thread.id, { ...byId.get(thread.id), ...thread })
        for (const thread of groupThreads) byId.set(thread.id, thread)
        const merged = [...byId.values()]
        saveThreads(merged)
        return merged
      })
    } catch {
      // Keep locally stored threads; the next live connection retries.
    }
  }

  function retryConnection() {
    void wakeServer()
    socketRef.current?.restart()
  }

  const activeRelayUrl = relayUrl(invite, settings.relayUrl)

  useEffect(() => {
    connectRelay(activeRelayUrl)
    return () => disconnectRelay()
  }, [activeRelayUrl])

  async function encryptedWireText(item: OutboxMessage): Promise<string> {
    if (isGlobalThread(item.threadId)) return item.text
    if (item.text !== item.plain) return item.text
    const loaded = identityRef.current
      ? null
      : await loadIdentity(item.sender).catch(() => null)
    const current = identityRef.current ?? loaded?.identity ?? null
    if (!current) return item.text
    identityRef.current = current
    const key = await sharedKey(current, item.threadId)
    if (!key) return item.text
    console.log('Encrypting for receiver', item.threadId)
    return JSON.stringify(await encryptText(item.plain, key))
  }

  async function syncAll() {
    const collected: WireMessage[] = []
    let cursor = syncCursorRef.current ?? undefined
    for (;;) {
      const params = new URLSearchParams({ chatId: '*', limit: '200' })
      if (cursor) {
        params.set('afterTime', cursor.time)
        params.set('afterId', cursor.id)
      }
      const url = apiUrl(`/api/messages?${params.toString()}`)
      let response: Response
      try {
        response = await fetch(url, {
          headers: authHeaders(),
        })
      } catch (error) {
        const type = error instanceof Error ? error.name : typeof error
        const msg = error instanceof Error ? error.message : String(error)
        logToAndroid(`HonDen sync fetch failed: ${type} ${msg}; url ${url}`)
        throw error
      }
      if (!response.ok) {
        logToAndroid(`HonDen sync http error: status ${response.status}; url ${url}`)
        throw new Error(`sync failed: ${response.status}`)
      }
      const items = (await response.json()) as WireMessage[]
      if (!Array.isArray(items)) throw new Error('sync returned invalid data')
      collected.push(...items)
      const last = items[items.length - 1]
      if (last) cursor = { time: last.time, id: last.id }
      if (items.length < 200) break
    }
    const decrypted = await Promise.all(
      collected.map((item) => toChatMessage(item, identityRef.current)),
    )
    setMessages((current) => mergeChatMessages(current, decrypted))
    if (cursor) syncCursorRef.current = cursor
    await syncMoments()
    clearOffline()
  }

  async function syncMoments() {
    const threadId = activeThreadId || globalThreadId
    const url = apiUrl(`/api/moments?chatId=${encodeURIComponent(threadId)}`)
    const response = await fetch(url, { headers: authHeaders() })
    if (!response.ok) return
    const items = (await response.json()) as Array<{ id: string; chatId: string; sender: string; text: string; time: string }>
    if (!Array.isArray(items)) return
    const parsed = await Promise.all(items.map((item) => toHoneyMoment(item, identityRef.current)))
    setMoments((current) => {
      const others = current.filter((m) => m.threadId !== threadId)
      return [...others, ...parsed.filter(Boolean) as HoneyMoment[]].sort(
        (a, b) => b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id),
      )
    })
  }

  async function deliverMessage(queued: OutboxMessage): Promise<boolean> {
    let item = queued
    const text = await encryptedWireText(item)
    if (text !== item.text) {
      item = { ...item, text }
      upsertOutbox(item)
    }
    try {
      const response = await fetch(apiUrl('/api/messages'), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...authHeaders() },
        body: JSON.stringify({
          id: item.id,
          chatId: item.threadId,
          sender: item.sender,
          text: item.text,
          time: item.time,
        }),
      })
      if (!response.ok) {
        console.error('POST /api/messages failed', response.status)
        updateOutboxStatus(item.id, 'failed')
        setMessages((current) =>
          current.map((message) =>
            message.id === item.id ? { ...message, status: 'failed' } : message,
          ),
        )
        scheduleOffline()
        return false
      }
      removeOutbox(item.id)
      setMessages((current) =>
        current.map((message) =>
          message.id === item.id ? { ...message, status: 'sent' } : message,
        ),
      )
      clearOffline()
      return true
    } catch (error) {
      console.error('POST /api/messages error', error)
      updateOutboxStatus(item.id, 'failed')
      setMessages((current) =>
        current.map((message) =>
          message.id === item.id ? { ...message, status: 'failed' } : message,
        ),
      )
      scheduleOffline()
      return false
    }
  }

  async function flushOutbox() {
    if (flushingOutbox.current) return
    flushingOutbox.current = true
    try {
      const items = loadOutbox().filter((item) => item.status === 'sending')
      for (const item of items) await deliverMessage(item)
    } finally {
      flushingOutbox.current = false
    }
  }

  async function retryMessage(id: string) {
    const item = loadOutbox().find((entry) => entry.id === id)
    if (!item) return
    updateOutboxStatus(id, 'sending')
    setMessages((current) =>
      current.map((message) => (message.id === id ? { ...message, status: 'sending' } : message)),
    )
    await deliverMessage({ ...item, status: 'sending' })
  }

  async function sendMessage(threadId: string, text: string, gifUrl?: string) {
    const plain = (gifUrl ?? text).trim()
    if (!plain) return
    const id = randomId()
    const time = new Date().toISOString()
    const item: OutboxMessage = {
      id,
      threadId,
      sender: ownUsername,
      text: plain,
      plain,
      time,
      status: 'sending',
      kind: gifUrl ? 'gif' : 'text',
      gifUrl,
    }
    upsertOutbox(item)
    setMessages((current) => mergeChatMessages(current, [outboxToChatMessage(item)]))
    await deliverMessage(item)
  }

  async function deleteMessage(id: string) {
    removeOutbox(id)
    setMessages((current) => current.filter((item) => item.id !== id))
    try {
      await fetch(apiUrl(`/api/messages/${encodeURIComponent(id)}`), {
        method: 'DELETE',
        headers: authHeaders(),
      })
    } catch {
      return
    }
  }

  async function finishLogin(
    name: string,
    loginNotice?: string,
    token?: string,
    password?: string,
  ) {
    logToAndroid(
      `HonDen login success, token present ${token ? 'yes' : 'no'}, at ${new Date().toISOString()}`,
    )
    clearChatStorage()
    setChatStorageUser(name)
    setThreads([])
    setMessages([])
    setActiveThreadId('')
    setBlockedGlobalSenders([])
    if (token) localStorage.setItem('honden.token', token)
    let loaded: LoadedIdentity
    try {
      loaded = await loadIdentity(name, password)
    } catch (error) {
      const mismatch = error instanceof KeyMismatchError
      logToAndroid(`HonDen identity mismatch during login: ${mismatch ? 'yes' : 'no'}`)
      signOut(
        mismatch ? error.message : genericKeyError,
        mismatch ? 'finishLogin:key-mismatch' : 'finishLogin:identity-load-failed',
      )
      return
    }
    identityRef.current = loaded.identity
    setIdentity(loaded.identity)
    await publishKey(name, loaded.identity, loaded.fromBackup, loaded.fromPassword)
    await ensureKeyBackup(loaded.identity, password)
    syncCursorRef.current = null
    ownUsername = name
    setUsername(name)
    setNotice(loginNotice ?? '')
    localStorage.setItem('honden.username', name)
    setUser((current) => ({ ...current, id: name, username: name, displayName: 'You' }))
    resetRoot('chats')
  }

  function beginLongPress(id: string) {
    if (longPressTimer.current !== undefined) window.clearTimeout(longPressTimer.current)
    longPressTimer.current = window.setTimeout(() => {
      setLongPressedId(id)
      if (longPressClearTimer.current !== undefined) window.clearTimeout(longPressClearTimer.current)
      longPressClearTimer.current = window.setTimeout(() => setLongPressedId(''), 2200)
    }, 500)
  }

  function cancelLongPress() {
    if (longPressTimer.current !== undefined) window.clearTimeout(longPressTimer.current)
  }

  function copyMessage(text: string) {
    if (navigator.clipboard?.writeText) void navigator.clipboard.writeText(text)
    setLongPressedId('')
  }

  function openThread(id: string) {
    setActiveThreadId(id)
    navigate('chat')
  }

  function openMoments() {
    setHasNewMoment(false)
    navigate('moments')
    void syncMoments()
  }

  async function readFileAsDataUrl(file: File): Promise<string> {
    const buffer = await file.arrayBuffer()
    const bytes = new Uint8Array(buffer)
    let binary = ''
    const chunk = 0x8000
    for (let i = 0; i < bytes.length; i += chunk) {
      binary += String.fromCharCode(...bytes.subarray(i, i + chunk))
    }
    const base64 = btoa(binary)
    const lowerName = file.name.toLowerCase()
    const type = file.type || (
      lowerName.endsWith('.mp3') ? 'audio/mpeg'
      : lowerName.endsWith('.wav') ? 'audio/wav'
      : lowerName.endsWith('.mp4') ? 'video/mp4'
      : 'application/octet-stream'
    )
    return `data:${type};base64,${base64}`
  }

  async function createMoment(input: {
    description: string
    file?: File
    scheme?: string
    artist?: { artistName: string; title: string; songUrl?: string; presetName?: string }
    audio?: { file: File; scheme?: string }
    preset?: { file: File; scheme?: string; synth: ArtistSynth }
  }): Promise<string | null> {
    const threadId = activeThreadId || globalThreadId
    const description = input.description.trim().slice(0, 200)
    let payload: string | null

    if (input.artist) {
      const artist: {
        artistName: string
        title: string
        songUrl?: string
        presetName?: string
        audio?: ArtistAudio
        preset?: ArtistPreset
      } = { ...input.artist }
      if (input.audio) {
        const audioFile = input.audio.file
        const invalid = !isArtistAudioFile(audioFile)
          ? AUDIO_BAD_TYPE_MESSAGE
          : audioFile.size <= 0
            ? 'Could not read that audio file. Try a different one.'
            : audioFile.size > MAX_AUDIO_BYTES
              ? AUDIO_TOO_BIG_MESSAGE
              : null
        if (invalid) return invalid
        const info = momentDetailsFrom(audioFile, input.audio.scheme)
        try {
          artist.audio = {
            name: audioFile.name,
            size: audioFile.size,
            dataUrl: await readFileAsDataUrl(audioFile),
          }
        } catch (error) {
          const reason = momentDetail(info, error)
          logToAndroid(`HonDen artist audio read failed: ${reason}`)
          return `Could not read that audio file (${reason}). Try a different one.`
        }
      }
      if (input.preset) {
        const presetFile = input.preset.file
        const invalid = validateArtistPreset({
          synth: input.preset.synth,
          name: presetFile.name,
          size: presetFile.size,
        })
        if (invalid) return invalid
        const info = momentDetailsFrom(presetFile, input.preset.scheme)
        try {
          artist.preset = {
            synth: input.preset.synth,
            name: presetFile.name,
            size: presetFile.size,
            dataUrl: await readFileAsDataUrl(presetFile),
          }
        } catch (error) {
          const reason = momentDetail(info, error)
          logToAndroid(`HonDen artist preset read failed: ${reason}`)
          return `Could not read that preset file (${reason}). Try a different one.`
        }
      }
      payload = encodeMomentPayload({ description, artist })
      if (!payload) return 'Add an artist name, a title, and one song link, preset, or audio file.'
    } else {
      const file = input.file
      if (!file) return 'Add one image or one video to post a moment.'
      const fileType = file.type || ''
      const info = momentDetailsFrom(file, input.scheme)
      const detail = (error?: unknown) => momentDetail(info, error)
      const isImage = fileType.startsWith('image/') || /\.(png|jpe?g|gif|webp|heic|heif|bmp)$/i.test(file.name)
      const isVideo = fileType.startsWith('video/') || /\.(mp4|mov|webm|m4v|3gp)$/i.test(file.name)
      if (!isImage && !isVideo) return `Choose an image or a video. (${detail()})`
      if (file.size <= 0) {
        const reason = detail('ValidationError: size is 0')
        logToAndroid(`HonDen moment read failed: ${reason}`)
        return `Could not read that file (${reason}). Try a different one.`
      }
      if (isImage && file.size > 10 * 1024 * 1024) return 'That image is too big. Images can be up to 10 MB.'
      if (isVideo && file.size > 50 * 1024 * 1024) return 'That video is too big. Videos can be up to 50 MB.'

      let dataUrl = ''
      try {
        dataUrl = await readFileAsDataUrl(file)
      } catch (error) {
        const reason = detail(error)
        logToAndroid(`HonDen moment read failed: ${reason}`)
        return `Could not read that file (${reason}). Try a different one.`
      }
      if (!dataUrl) {
        const reason = detail('TypeError: empty data URL')
        logToAndroid(`HonDen moment read failed: ${reason}`)
        return `Could not read that file (${reason}). Try a different one.`
      }
      payload = encodeMomentPayload({ description, mediaKind: isImage ? 'image' : 'video', mediaDataUrl: dataUrl })
      if (!payload) return 'Could not read that file. Try a different one.'
    }

    let text = payload
    if (!isGlobalThread(threadId)) {
      const current = identityRef.current ?? (await loadIdentity(ownUsername).catch(() => null))?.identity ?? null
      if (current) {
        identityRef.current = current
        const key = await sharedKey(current, threadId)
        if (key) text = JSON.stringify(await encryptText(payload, key))
      }
    }
    const response = await fetch(apiUrl('/api/moments'), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...authHeaders() },
      body: JSON.stringify({
        chatId: threadId,
        text,
        isArtist: Boolean(decodeMomentPayload(payload)?.artist),
      }),
    })
    if (!response.ok) return 'Could not post that moment. Try again.'
    const saved = (await response.json()) as WireMoment
    const moment = await toHoneyMoment(saved, identityRef.current)
    if (moment) {
      setMoments((current) => [...current.filter((m) => m.id !== moment.id), moment].sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id)))
    }
    return null
  }

  async function deleteMoment(id: string) {
    await fetch(apiUrl(`/api/moments/${encodeURIComponent(id)}`), {
      method: 'DELETE',
      headers: authHeaders(),
    }).catch(() => undefined)
    setMoments((current) => current.filter((m) => m.id !== id))
  }

  async function heartMoment(id: string) {
    const target = moments.find((moment) => moment.id === id)
    if (!target) return

    const wasLiked = target.heartedByMe
    const previousCount = target.likeCount ?? 0
    const optimistic = optimisticLikeState(wasLiked, previousCount)
    setMoments((current) => current.map((m) => m.id === id ? { ...m, ...optimistic } : m))

    try {
      const response = await fetch(apiUrl(`/api/moments/${encodeURIComponent(id)}/like`), {
        method: 'POST',
        headers: authHeaders(),
      })
      if (!response.ok) throw new Error('like request failed')
      const saved = (await response.json()) as Pick<WireMoment, 'likeCount' | 'likedByMe'>
      setMoments((current) => current.map((m) => m.id === id ? {
        ...m,
        heartedByMe: saved.likedByMe === true,
        likeCount: saved.likeCount ?? 0,
      } : m))
    } catch {
      setMoments((current) => current.map((m) => m.id === id ? {
        ...m,
        heartedByMe: wasLiked,
        likeCount: previousCount,
      } : m))
    }
  }

  async function addByUsername(raw: string, allowSelf = false): Promise<boolean> {
    const username = normalizeUsername(raw)
    if (!username || (!allowSelf && username === ownUsername)) return false
    const local = localPeople.find((item) => item.username === username)
    const account = local || allowSelf ? null : await lookupAccount(username)
    if (!local && !account && !allowSelf) return false
    const person = local ?? { name: account ?? username, username }
    const existing = loadThreads()
    if (!existing.some((thread) => thread.id === username)) {
      saveThreads([
        ...existing,
        { id: username, name: person.name, username, createdAt: Date.now() },
      ])
      setThreads(loadThreads())
    }
    return true
  }

  async function newThread(name: string) {
    const username = normalizeUsername(name)
    if (await addByUsername(username)) {
      setActiveThreadId(username)
      navigate('chat')
    }
  }

  async function createGroup(name: string, members: string[]): Promise<string | null> {
    const cleanName = name.trim().replace(/\s+/g, ' ')
    if (cleanName.length < 2 || cleanName.length > 30 || !/^[A-Za-z0-9][A-Za-z0-9 -]*[A-Za-z0-9]$/.test(cleanName) && !/^[A-Za-z0-9]{2}$/.test(cleanName)) {
      return 'Group name must be 2-30 characters (letters, numbers, spaces, hyphens).'
    }
    const picked = Array.from(new Set(members.map((m) => normalizeUsername(m)).filter(Boolean))).filter((m) => m !== ownUsername)
    if (picked.length < 1) return 'Pick at least one person to add.'
    try {
      const response = await fetch(apiUrl('/api/groups'), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...authHeaders() },
        body: JSON.stringify({ name: cleanName, members: picked }),
      })
      const data = (await response.json().catch(() => ({}))) as { id?: string; name?: string; creator?: string; members?: string[]; createdAt?: string; error?: string }
      if (!response.ok || typeof data.id !== 'string' || typeof data.name !== 'string') {
        return typeof data.error === 'string' ? data.error : "We couldn't create that group. Try again."
      }
      const thread: Thread = {
        id: data.id,
        name: data.name,
        username: data.name,
        createdAt: Date.parse(data.createdAt ?? '') || Date.now(),
        kind: 'group',
        creator: data.creator,
        members: Array.isArray(data.members) ? data.members : [],
      }
      setThreads((current) => {
        const next = [...current.filter((t) => t.id !== thread.id), thread]
        saveThreads(next)
        return next
      })
      setActiveThreadId(thread.id)
      navigate('chat')
      return null
    } catch {
      return "We couldn't create that group. Try again."
    }
  }

  function acceptInvite() {
    void addByUsername(ownUsername, true)
    resetRoot('chats')
  }

  function newInvite() {
    const next = rotateInvite()
    setInvite(next)
  }

  function callPeerName(threadId: string) {
    return `@${threads.find((item) => item.id === threadId)?.username ?? threadId}`
  }

  function startCall(kind: CallKind) {
    void callManager.startOutgoing(activeThreadId, kind, callPeerName(activeThreadId))
  }

  function sendTyping(chatId: string, isTyping: boolean) {
    if (!chatId || !authToken) return
    // Deliberately no message text: only the chat ID, user ID and flag go out.
    socketRef.current?.send({ type: 'typing', chatId, userId: ownUsername, isTyping })
  }

  function stopTyping(chatId: string) {
    if (typingStartTimer.current !== undefined) {
      window.clearTimeout(typingStartTimer.current)
      typingStartTimer.current = undefined
    }
    if (typingStopTimer.current !== undefined) {
      window.clearTimeout(typingStopTimer.current)
      typingStopTimer.current = undefined
    }
    if (typingActive.current) {
      typingActive.current = false
      if (chatId) sendTyping(chatId, false)
    }
  }

  function changeDraft(value: string) {
    setDraft(value)
    const chatId = activeThreadId
    if (!chatId || !value.trim()) {
      stopTyping(chatId)
      return
    }
    if (typingStopTimer.current !== undefined) window.clearTimeout(typingStopTimer.current)
    typingStopTimer.current = window.setTimeout(() => stopTyping(chatId), TYPING_STOP_MS)
    // One "is typing" per burst: wait 300ms from the first keystroke, then
    // never re-send while the same burst continues.
    if (!typingActive.current && typingStartTimer.current === undefined) {
      typingStartTimer.current = window.setTimeout(() => {
        typingStartTimer.current = undefined
        if (!typingActive.current) {
          typingActive.current = true
          sendTyping(chatId, true)
        }
      }, TYPING_START_MS)
    }
  }

  function insertEmoji(emoji: string) {
    const node = composerRef.current
    const start = node?.selectionStart ?? draft.length
    const end = node?.selectionEnd ?? draft.length
    const next = `${draft.slice(0, start)}${emoji}${draft.slice(end)}`
    changeDraft(next)
    window.setTimeout(() => {
      node?.focus()
      node?.setSelectionRange(start + emoji.length, start + emoji.length)
    }, 0)
  }

  function mentionUser(username: string) {
    changeDraft(draft.replace(/(^|\s)@([a-z0-9_]*)$/, `$1@${username} `))
    composerRef.current?.focus()
  }

  function sendGif(gif: GifResult, chatId = activeThreadId) {
    stopTyping(chatId)
    void sendMessage(chatId, '', gif.url)
    setPickerOpen(false)
  }

  function submitDraft(chatId = activeThreadId) {
    const value = draft.trim()
    if (!value) return
    stopTyping(chatId)
    void sendMessage(chatId, value)
    setDraft('')
  }

  async function saveProfile(patch: ProfilePatch) {
    setUser((current) => ({ ...current, ...patch }))
    koFiUrlByUser.delete(ownUsername)
    const token = getSignalToken()
    if (!token) return
    const body = JSON.stringify(patch)
    try {
      await Promise.allSettled([
        fetch(apiUrl(`/api/auth/profile`), {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
          body,
        }),
        // The live relay stores the public Ko-fi link for other artists' Tip buttons.
        fetch(apiUrl(`/api/profile`), {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
          body,
        }),
      ])
    } catch {
      return
    }
  }

  async function revokeDevice(id: string) {
    setDevices((current) => current.filter((device) => device.id !== id))
    const token = getSignalToken()
    if (!token) return
    try {
      await fetch(apiUrl(`/api/auth/devices/${id}`), {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${token}` },
      })
    } catch {
      return
    }
  }

  function signOut(message = '', source = 'unknown') {
    logToAndroid(`HonDen signOut called from ${source}`)
    clearChatStorage()
    setChatStorageUser(null)
    setThreads([])
    setMessages([])
    setActiveThreadId('')
    setBlockedGlobalSenders([])
    localStorage.removeItem('honden.token')
    localStorage.removeItem('honden.auth')
    localStorage.removeItem('honden.auth_token')
    localStorage.removeItem('token')
    localStorage.removeItem('honden.username')
    localStorage.removeItem('honden.user')
    syncCursorRef.current = null
    ownUsername = fallbackUsername
    setUsername(fallbackUsername)
    setUser({ ...defaultUser, id: fallbackUsername, username: fallbackUsername, displayName: 'You' })
    identityRef.current = null
    setIdentity(null)
    setNotice(message)
    setModal(null)
    resetRoot('onboarding')
  }

  async function blockContact(contactId: string) {
    const token = getSignalToken()
    const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(
      contactId,
    )
    if (token && isUuid) {
      try {
        await fetch(apiUrl(`/api/contacts/${contactId}`), {
          method: 'PATCH',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${token}`,
          },
          body: JSON.stringify({ status: 'blocked' }),
        })
      } catch {
        return
      }
    }
    setThreads((current) => current.filter((thread) => thread.id !== contactId))
    if (activeThreadId === contactId) goBack()
  }

  function blockGlobalSender(senderId: string) {
    const sender = normalizeUsername(senderId)
    if (!sender || blockedGlobalSenders.includes(sender)) return
    const next = [...blockedGlobalSenders, sender]
    setBlockedGlobalSenders(next)
    saveBlockedGlobalSenders(next)
    setNotice(`Messages from @${sender} are hidden in global chat.`)
  }

  async function reportGlobalMessage(message: ChatMessage) {
    try {
      const response = await fetch(apiUrl('/api/global/report'), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          messageId: message.id,
          reporter: ownUsername,
          sender: normalizeUsername(message.senderId),
        }),
      })
      setNotice(response.ok ? 'Thanks — we’ll take a look.' : 'Thanks — we’ll take a look.')
    } catch {
      setNotice('Thanks — we’ll take a look.')
    }
  }

  const visibleThreads = settings.showGlobalChat ? [globalThread, scienceThread, ...threads] : threads

  let screenView = (
    <Onboarding
      notice={notice}
      onDone={(name, loginNotice, token, password) =>
        void finishLogin(name, loginNotice, token, password)
      }
    />
  )

  if (screen === 'invite') {
    screenView = (
      <Onboarding
        invite
        notice={notice}
        onDone={(name, loginNotice, token, password) => {
          void (async () => {
            await finishLogin(name, loginNotice, token, password)
            acceptInvite()
          })()
        }}
      />
    )
  } else if (screen === 'addUser') {
    screenView = <AddUser onAdd={addByUsername} onBack={() => { goBack() }} />
  } else if (screen === 'settings') {
    screenView = (
      <Settings
        settings={settings}
        update={update}
        layout={layout}
        onBack={() => { goBack() }}
        relayState={status.relayState}
        peerCount={status.peerCount}
        inviteLink={inviteUrl(invite)}
        onNewInvite={newInvite}
        installPrompt={installPrompt}
        onLogout={() => signOut('', 'settings:logout')}
      />
    )
  } else if (screen === 'moments') {
    const threadId = activeThreadId || globalThreadId
    const threadName = isGlobalThread(threadId) ? threadId : `@${threadId}`
    screenView = (
      <HoneyMoments
        threadName={threadName}
        moments={moments.filter((m) => m.threadId === threadId)}
        ownUsername={ownUsername}
        creating={momentForm}
        onCreateChange={setMomentFormOpen}
        onBack={() => { goBack() }}
        onCreate={createMoment}
        onDelete={deleteMoment}
        onHeart={heartMoment}
      />
    )
  } else if (screen === 'chat') {
    const thread =
      (activeThreadId === globalThreadId
        ? globalThread
        : activeThreadId === scienceThreadId
          ? scienceThread
          : threads.find((item) => item.id === activeThreadId)) ?? threads[0]
    const threadId = thread?.id ?? activeThreadId
    const isGlobal = isGlobalThread(threadId)
    const isGroup = thread?.kind === 'group' || isGroupThreadId(threadId)
    const visible = messages
      .filter((message) => message.threadId === threadId)
      .filter(
        (message) =>
          !isGlobal || !blockedGlobalSenders.includes(normalizeUsername(message.senderId)),
      )
    const memberNames = isGlobal
      ? Array.from(new Set(visible.map((message) => message.senderId).filter(Boolean)))
      : []
    const mentionMatch = /(^|\s)@([a-z0-9_]*)$/.exec(draft)
    const mentionCandidates = mentionMatch
      ? localPeople.filter((person) => person.username.startsWith(mentionMatch[2]))
      : []

    screenView = (
      <div
        className="chat-layout app-safe-bottom h-[100dvh] w-full bg-warm-cream text-warm-charcoal"
        data-columns={layout.columns}
        data-details={detailsOpen ? 'open' : 'closed'}
        data-mobile-view="chat"
      >
        <aside className="chat-layout__list border-r border-border bg-white" aria-label="Your conversations">
          <EmptyChat
            compact
            threads={visibleThreads}
            messages={messages}
            connection={connection}
            connectionDetail={connectionDetail}
            loading={chatsLoading}
            onRetry={retryConnection}
            onOpenSettings={() => navigate('settings')}
            onOpenThread={openThread}
            onNewThread={newThread}
            onAddUser={() => navigate('addUser')}
            onCreateGroup={createGroup}
            onOpenMoments={openMoments}
            hasNewMoment={hasNewMoment}
          />
        </aside>
        <div className="chat-layout__chat flex min-w-0 flex-col">
          <header className="flex shrink-0 flex-wrap items-center gap-x-3 gap-y-2 border-b border-border bg-white px-4 py-3">
            <button
              type="button"
              onClick={() => { goBack() }}
              aria-label="Back to chats"
              className="flex h-12 w-12 items-center justify-center rounded-xl text-warm-charcoal transition hover:bg-warm-cream md:h-11 md:w-11"
            >
              ←
            </button>
            <div className="min-w-[8rem] flex-1">
              {isGlobal ? (
                <>
                  <p className="readable-text break-words font-semibold text-warm-charcoal">
                    {thread?.name ?? 'Someone'}
                  </p>
                  <p className="text-[13px] text-soft-grey">
                    A shared channel for everyone in HonDen.
                  </p>
                </>
              ) : isGroup ? (
                <>
                  <p className="readable-text break-words font-semibold text-warm-charcoal">
                    #{thread?.name ?? 'group'}
                  </p>
                  <p className="text-[13px] text-soft-grey">Private group — only members can see this.</p>
                </>
              ) : (
                <>
                  <p className="readable-text truncate font-semibold text-warm-charcoal">
                    {thread?.name ?? 'Someone'}{' '}
                    <span className="font-normal text-soft-grey">
                      @{thread?.username ?? 'someone'}
                    </span>
                  </p>
                  <p className="flex min-w-0 items-center gap-1 text-[12px] text-soft-grey">
                    <Lock size={10} className="shrink-0 text-heart-pink" aria-hidden="true" />
                    <span className="truncate">
                      Only you and @{thread?.username ?? 'someone'} can read this.
                    </span>
                  </p>
                </>
              )}
            </div>
            <ConnectionPill
              status={connection}
              detail={connectionDetail}
              onRetry={retryConnection}
            />
            {layout.width < 768 ? (
              <UserAvatarButton
                user={user}
                onProfile={() => setModal('profile')}
                className="h-11 w-11"
              />
            ) : (
              <UserChip
                user={user}
                onProfile={() => setModal('profile')}
                onSecurity={() => setModal('security')}
              />
            )}
            {!isGlobal && (
              <div className="flex shrink-0 items-center gap-2">
                <button
                  type="button"
                  onClick={() => startCall('voice')}
                  aria-label={`Voice call @${thread?.username ?? 'someone'}`}
                  className="flex min-h-12 items-center gap-1.5 rounded-xl border border-heart-pink bg-white px-2.5 py-2 text-xs font-bold text-heart-pink transition hover:bg-soft-blush md:min-h-11 md:text-sm"
                >
                  <Phone size={16} />
                  <span>Voice</span>
                </button>
                <button
                  type="button"
                  onClick={() => startCall('video')}
                  aria-label={`Video call @${thread?.username ?? 'someone'}`}
                  className="flex min-h-12 items-center gap-1.5 rounded-xl bg-heart-pink px-2.5 py-2 text-xs font-bold text-white transition hover:bg-deep-rose md:min-h-11 md:text-sm"
                >
                  <Video size={16} />
                  <span>Video</span>
                </button>
              </div>
            )}
            {layout.columns === 2 && (
              <button
                type="button"
                onClick={() => setDetailsOpen((open) => !open)}
                aria-expanded={detailsOpen}
                className="min-h-11 rounded-xl border border-border px-3 text-sm font-bold text-pink-ink transition hover:bg-soft-blush"
              >
                Details
              </button>
            )}
          </header>

          {isGroup && (
            <div className="mx-4 mt-3 rounded-2xl border border-border bg-soft-blush/40 px-4 py-3">
              <div className="flex flex-wrap items-start justify-between gap-3">
                <div>
                  <p className="text-sm font-bold text-warm-charcoal">Hive Call</p>
                  <p className="text-[13px] text-soft-grey">
                    {hiveRoom
                      ? `Warm den open · ${hiveRoom.participants?.length ?? 0}/${hiveRoom.max ?? 4} people · join as a listener`
                      : 'A calm voice space for this group. No pressure to talk.'}
                  </p>
                </div>
                <div className="flex flex-wrap gap-2">
                  {!hiveRoom ? (
                    <button type="button" disabled={hiveBusy} onClick={() => void hiveAction(threadId, 'start')} className="rounded-xl bg-heart-pink px-3 py-2 text-sm font-bold text-white disabled:opacity-60">Start Hive Call</button>
                  ) : hiveRoom.participants?.some((p: any) => p.username === ownUsername) ? (
                    <>
                      <button type="button" disabled={hiveBusy} onClick={() => void hiveAction(threadId, 'buzz')} className="rounded-xl border border-border bg-white px-3 py-2 text-sm font-semibold text-warm-charcoal disabled:opacity-60">
                        {hiveRoom.participants?.find((p:any)=>p.username===ownUsername)?.handUp ? 'Listening again' : 'Buzz in'}
                      </button>
                      <button type="button" disabled={hiveBusy} onClick={() => void hiveAction(threadId, 'pass')} className="rounded-xl border border-border bg-white px-3 py-2 text-sm font-semibold text-warm-charcoal disabled:opacity-60">Pass the honey</button>
                      <button type="button" disabled={hiveBusy} onClick={() => void hiveAction(threadId, 'leave')} className="rounded-xl border border-border bg-white px-3 py-2 text-sm font-semibold text-warm-charcoal disabled:opacity-60">Leave</button>
                      {hiveRoom.creator === ownUsername && (
                        <button type="button" disabled={hiveBusy} onClick={() => void hiveAction(threadId, 'end')} className="rounded-xl border border-soft-red px-3 py-2 text-sm font-semibold text-soft-red disabled:opacity-60">End for everyone</button>
                      )}
                    </>
                  ) : (
                    <button type="button" disabled={hiveBusy} onClick={() => void hiveAction(threadId, 'join')} className="rounded-xl bg-heart-pink px-3 py-2 text-sm font-bold text-white disabled:opacity-60">Join as listener</button>
                  )}
                </div>
              </div>
              {hiveRoom && hiveRoom.participants?.some((p: any) => p.username === ownUsername) && (
                <p className="mt-2 text-[13px] text-soft-grey">BORK: Welcome in. You can listen quietly, or buzz in when you want to talk.</p>
              )}
              {hiveRoom && (() => {
                const participants = (hiveRoom.participants ?? []) as any[]
                const speakers = participants.filter((p) => p.handUp)
                const autoSpeaker = speakers[0]?.username || ''
                const focusSubject = hiveManualFocus?.type === 'subject' && hiveSubject
                const focusPerson = hiveManualFocus?.type === 'person' ? hiveManualFocus.username : (focusSubject ? '' : autoSpeaker)
                const centerLabel = focusSubject
                  ? `Talking about: ${hiveSubject?.label}`
                  : focusPerson
                    ? `@${focusPerson}`
                    : 'Listening together'
                const centerSub = focusSubject
                  ? 'Subject in focus'
                  : focusPerson
                    ? (speakers.some((s) => s.username === focusPerson) ? 'buzzing in' : 'in focus')
                    : 'quiet moment'
                const ordered = [...participants].sort((a,b) => (a.username === focusPerson ? 1 : 0) - (b.username === focusPerson ? 1 : 0))
                const outer = ordered.filter((p) => !(focusPerson && p.username === focusPerson) && !(focusSubject)).slice(0, 5)
                const ring = focusSubject ? ordered.slice(0, 6) : outer
                const Hex = ({ label, sub, active, speaker, onClick }: {label:string; sub:string; active?:boolean; speaker?:boolean; onClick?:()=>void}) => (
                  <button type="button" onClick={onClick} className={`flex h-24 w-24 items-center justify-center px-2 text-center text-[11px] font-semibold transition ${active ? 'bg-[#f6d365] text-warm-charcoal shadow-[0_0_0_2px_#f3c969,0_8px_24px_rgba(246,211,101,0.45)]' : 'bg-[#fff7fb] text-soft-grey border border-[#f2d9e5] shadow-[0_0_0_1px_#f7e8ef,0_6px_18px_rgba(255,182,213,0.25)]'}`} style={{ clipPath: 'polygon(25% 6%, 75% 6%, 100% 50%, 75% 94%, 25% 94%, 0% 50%)' }}>
                    <span><span className="block break-words leading-tight">{label}</span><span className="mt-1 block text-[10px] font-normal opacity-80">{sub}</span>{speaker ? <span className="mt-1 block text-[10px]">warm glow</span> : null}</span>
                  </button>
                )
                return (
                  <div className="mt-3">
                    <div className="flex flex-wrap items-center justify-center gap-3">
                      {ring.slice(0,2).map((p:any) => (
                        <Hex key={p.username} label={`@${p.username}`} sub={p.handUp ? 'buzzing' : 'listening'} onClick={() => setHiveManualFocus({type:'person', username: p.username})} />
                      ))}
                      <Hex label={centerLabel} sub={centerSub} active onClick={() => setHiveManualFocus(null)} />
                      {ring.slice(2,4).map((p:any) => (
                        <Hex key={p.username} label={`@${p.username}`} sub={p.handUp ? 'buzzing' : 'listening'} onClick={() => setHiveManualFocus({type:'person', username: p.username})} />
                      ))}
                    </div>
                    {ring.length > 4 && (
                      <div className="mt-2 flex flex-wrap items-center justify-center gap-3">
                        {ring.slice(4,6).map((p:any) => (
                          <Hex key={p.username} label={`@${p.username}`} sub={p.handUp ? 'buzzing' : 'listening'} onClick={() => setHiveManualFocus({type:'person', username: p.username})} />
                        ))}
                      </div>
                    )}
                    <div className="mt-3 flex flex-wrap gap-2">
                      <button type="button" onClick={() => setHiveShowSubject((v)=>!v)} className="rounded-xl border border-border bg-white px-3 py-2 text-xs font-semibold text-warm-charcoal">Focus subject</button>
                      {hiveSubject && <button type="button" onClick={() => { setHiveManualFocus({type:'subject'}); }} className="rounded-xl border border-border bg-white px-3 py-2 text-xs font-semibold text-warm-charcoal">Put subject in center</button>}
                      {hiveManualFocus && <button type="button" onClick={() => setHiveManualFocus(null)} className="rounded-xl border border-border bg-white px-3 py-2 text-xs font-semibold text-warm-charcoal">Back to auto-focus</button>}
                    </div>
                    {hiveShowSubject && (
                      <div className="mt-2 flex flex-wrap gap-2">
                        <input value={hiveSubjectDraft} onChange={(e)=>setHiveSubjectDraft(e.target.value)} placeholder="Paper / song / picture name" className="min-w-[180px] flex-1 rounded-xl border border-border bg-white px-3 py-2 text-sm" />
                        <button type="button" onClick={() => { const label = hiveSubjectDraft.trim(); if (!label) return; setHiveSubject({kind:'note', label}); setHiveManualFocus({type:'subject'}); setHiveShowSubject(false); }} className="rounded-xl bg-heart-pink px-3 py-2 text-sm font-bold text-white">Focus</button>
                      </div>
                    )}
                  </div>
                )
              })()}
              {hiveNotice && <p className="mt-2 text-sm text-deep-rose">{hiveNotice}</p>}
              {hiveMedia.error && <p className="mt-2 text-sm text-deep-rose">{hiveMedia.error}</p>}
              <p className="mt-2 text-[12px] text-soft-grey">v1: voice-first room lobby (max 4). No recording. Only this group can see or join.</p>
              {hiveMedia.remoteStreams.map((r) => (
                <audio key={r.username} autoPlay playsInline ref={(el) => { if (el && el.srcObject !== r.stream) el.srcObject = r.stream }} />
              ))}
            </div>
          )}

          <div
            ref={messageBounce.ref}
            style={messageBounce.style}
            onTouchStart={messageBounce.onTouchStart}
            onTouchMove={messageBounce.onTouchMove}
            onTouchEnd={messageBounce.onTouchEnd}
            onTouchCancel={messageBounce.onTouchCancel}
            className="touch-scroll min-h-0 flex-1 space-y-3 overflow-y-auto overflow-x-hidden bg-warm-cream p-4"
          >
            {isGlobal && (
              <p className="rounded-xl bg-warm-amber/20 px-3 py-2 text-center text-[13px] font-semibold text-warm-charcoal">
                {globalNotice}
              </p>
            )}
            {visible.length === 0 && (
              <div className="flex h-full items-center justify-center px-4">
                <p className="max-w-sm text-center text-[13px] text-soft-grey">
                  No messages yet. Say hello — they'll be glad to hear from you.
                </p>
              </div>
            )}
            {visible.map((message) => (
              <div
                key={message.id}
                className={`flex ${message.from === 'me' ? 'justify-end' : 'justify-start'}`}
              >
                <div
                  onTouchStart={() => beginLongPress(message.id)}
                  onTouchEnd={cancelLongPress}
                  onTouchMove={cancelLongPress}
                  onTouchCancel={cancelLongPress}
                  className={`max-w-[78%] rounded-2xl border px-4 py-3 shadow-soft ${
                    longPressedId === message.id ? 'bubble-pressed' : ''
                  } ${
                    message.from === 'me'
                      ? 'border-border bg-soft-blush'
                      : 'border-border bg-white'
                  }`}
                >
                  <p className="readable-text mb-1 font-semibold text-soft-grey">
                    {message.senderId}
                  </p>
                  {message.deleted ? (
                    <p className="text-sm italic text-soft-grey">Message deleted</p>
                  ) : message.kind === 'gif' && message.gifUrl ? (
                    <img
                      src={message.gifUrl}
                      alt="GIF"
                      className="max-h-64 rounded-xl border border-border object-cover"
                    />
                  ) : (
                    <p className="message-text whitespace-pre-wrap text-warm-charcoal">
                      {message.text}
                    </p>
                  )}
                  <div className="mt-1 flex items-center justify-between gap-4 text-[13px] text-soft-grey">
                    <span>{message.time}</span>
                    {(!isGlobal || message.from === 'me') && (
                      <button
                        type="button"
                        onClick={() => deleteMessage(message.id)}
                        className="flex min-h-11 items-center px-2 text-soft-red transition hover:text-deep-rose md:min-h-11"
                      >
                        Delete
                      </button>
                    )}
                  </div>
                  {message.status === 'sending' && (
                    <p className="mt-1 text-[13px] text-soft-grey">Sending...</p>
                  )}
                  {message.status === 'failed' && (
                    <button
                      type="button"
                      onClick={() => void retryMessage(message.id)}
                      className="mt-1 min-h-11 text-left text-[13px] text-soft-red underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-heart-pink"
                    >
                      This message didn't send. Tap to try again.
                    </button>
                  )}
                  {longPressedId === message.id && (
                    <div className="mt-2 flex gap-2 border-t border-border pt-2">
                      <button
                        type="button"
                        onClick={() => copyMessage(message.text)}
                        className="min-h-11 flex-1 rounded-xl border border-border px-3 text-[13px] font-semibold text-warm-charcoal"
                      >
                        Copy
                      </button>
                      {(!isGlobal || message.from === 'me') && (
                        <button
                          type="button"
                          onClick={() => {
                            setLongPressedId('')
                            void deleteMessage(message.id)
                          }}
                          className="min-h-11 flex-1 rounded-xl border border-soft-red px-3 text-[13px] font-semibold text-soft-red"
                        >
                          Delete
                        </button>
                      )}
                    </div>
                  )}
                  {isGlobal && message.from === 'them' && (
                    <div className="mt-2 flex gap-2 border-t border-border pt-2">
                      <button
                        type="button"
                        onClick={() => void reportGlobalMessage(message)}
                        className="min-h-11 flex-1 rounded-xl border border-border px-3 text-[13px] font-semibold text-warm-charcoal"
                      >
                        Report
                      </button>
                      <button
                        type="button"
                        onClick={() => blockGlobalSender(message.senderId)}
                        className="min-h-11 flex-1 rounded-xl border border-soft-red px-3 text-[13px] font-semibold text-soft-red"
                      >
                        Block
                      </button>
                    </div>
                  )}
                </div>
              </div>
            ))}
            {typingLabel(typingByThread[threadId] ?? []) && (
              <div className="flex justify-start" role="status" aria-live="polite">
                <div className="flex items-center gap-2 rounded-2xl border border-border bg-warm-cream px-4 py-2 text-[13px] text-soft-grey">
                  <span>{typingLabel(typingByThread[threadId] ?? [])}</span>
                  <span className="typing-indicator" aria-hidden="true">
                    <span />
                    <span />
                    <span />
                  </span>
                </div>
              </div>
            )}
          </div>

          <div className="relative z-20 shrink-0 border-t border-border bg-white p-4">
            {pickerOpen && (
              <MediaPicker
                onEmoji={insertEmoji}
                onGif={(gif) => sendGif(gif, threadId)}
                onClose={() => setPickerOpen(false)}
              />
            )}
            {mentionCandidates.length > 0 && (
              <div className="absolute bottom-full left-4 z-10 mb-2 w-56 rounded-2xl border border-border bg-white p-2 shadow-soft">
                {mentionCandidates.map((person) => (
                  <button
                    key={person.username}
                    type="button"
                    onClick={() => mentionUser(person.username)}
                    className="flex w-full flex-col rounded-xl px-3 py-2 text-left hover:bg-warm-cream"
                  >
                    <span className="text-sm font-semibold text-warm-charcoal">
                      {person.name}
                    </span>
                    <span className="text-[13px] text-soft-grey">@{person.username}</span>
                  </button>
                ))}
              </div>
            )}
            <div className="dm-composer flex w-full min-w-0 box-border items-center gap-[6px] overflow-hidden px-[8px]">
              <input
                ref={composerRef}
                type="text"
                inputMode="text"
                autoComplete="off"
                autoCorrect="off"
                autoCapitalize="sentences"
                enterKeyHint="send"
                aria-label="Message"
                value={draft}
                onChange={(event) => changeDraft(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === 'Enter') {
                    event.preventDefault()
                    submitDraft(threadId)
                  }
                }}
                placeholder="Message…"
                className="touch-auto min-h-[48px] min-w-0 flex-[1_1_auto] rounded-2xl border border-border bg-white px-3 py-2 text-base text-warm-charcoal outline-none placeholder:text-soft-grey focus:border-heart-pink"
              />
              <button
                type="button"
                onClick={openMoments}
                aria-label="Open Honey Moments"
                className={`honey-activation shrink-0 text-2xl${hasNewMoment ? ' honey-activation--new' : ''}`}
              >
                🍯
                {hasNewMoment && (
                  <span className="honey-activation__dot" aria-hidden="true" />
                )}
              </button>
              <button
                type="button"
                onClick={() => setPickerOpen((open) => !open)}
                aria-label="Open emoji and GIF picker"
                className="h-[36px] w-[36px] shrink-0 rounded-2xl border border-border bg-white text-base transition hover:bg-warm-cream"
              >
                ☺
              </button>
              <button
                type="button"
                onClick={() => submitDraft(threadId)}
                className="h-[48px] w-[48px] shrink-0 rounded-2xl bg-heart-pink text-base font-semibold text-white transition hover:bg-deep-rose"
              >
                Send
              </button>
            </div>
          </div>
        </div>
        <aside
          className="chat-layout__details touch-scroll overflow-y-auto overflow-x-hidden border-l border-border bg-white p-4"
          aria-label="Chat details"
        >
          <div className="flex items-center gap-3">
            <div className="flex h-11 w-11 shrink-0 items-center justify-center rounded-xl bg-soft-blush text-base font-bold text-pink-ink">
              {(thread?.name ?? '#').charAt(0).toUpperCase()}
            </div>
            <div className="min-w-0">
              <p className="readable-text break-words font-semibold text-warm-charcoal">
                {thread?.name ?? 'Someone'}
              </p>
              <p className="readable-text break-words text-soft-grey">
                @{thread?.username ?? 'someone'}
              </p>
            </div>
          </div>
          <p className="readable-text mt-4 flex items-center gap-2 text-soft-grey">
            <span
              aria-hidden="true"
              className={`h-2 w-2 shrink-0 rounded-full ${status.peerCount > 0 ? 'bg-leaf-green' : 'bg-warm-amber'}`}
            />
            {status.peerCount > 0 ? 'Online now' : 'Offline'}
          </p>

          <h3 className="readable-text mt-6 font-bold text-warm-charcoal">Bio</h3>
          <p className="readable-text mt-1 break-words text-soft-grey">
            {isGlobal ? globalNotice : 'No bio shared yet.'}
          </p>

          <h3 className="readable-text mt-6 font-bold text-warm-charcoal">Shared info</h3>
          <ul className="readable-text mt-1 space-y-1 text-soft-grey">
            <li>{visible.length} messages in this conversation</li>
            <li>Messages are end-to-end encrypted</li>
            {isGlobal && <li>Everyone in HonDen can see this channel</li>}
          </ul>

          {isGlobal && (
            <>
              <h3 className="readable-text mt-6 font-bold text-warm-charcoal">Members</h3>
              <ul className="readable-text mt-1 space-y-1 text-soft-grey">
                {memberNames.length > 0 ? (
                  memberNames.map((name) => <li key={name}>@{name}</li>)
                ) : (
                  <li>No members have posted yet</li>
                )}
              </ul>
            </>
          )}

          <div className="mt-6 space-y-2">
            <button
              type="button"
              onClick={() => setModal('profile')}
              className="w-full rounded-xl border border-border px-3 py-2 text-left text-sm text-warm-charcoal transition hover:bg-warm-cream"
            >
              Your profile
            </button>
            <button
              type="button"
              onClick={() => setModal('security')}
              className="w-full rounded-xl border border-border px-3 py-2 text-left text-sm text-warm-charcoal transition hover:bg-warm-cream"
            >
              Sessions & security
            </button>
            <button
              type="button"
              onClick={() => void blockContact(threadId)}
              className="w-full rounded-xl border border-soft-red px-3 py-2 text-left text-sm text-soft-red transition hover:bg-soft-blush"
            >
              Block contact
            </button>
          </div>
        </aside>
      </div>
    )
  } else if (screen === 'chats') {
    screenView = (
      <div className="app-safe-bottom h-[100dvh] min-h-0 w-full bg-warm-cream md:flex">
        <aside className="hidden w-[280px] shrink-0 flex-col items-center gap-3 border-r border-border bg-white py-4 md:flex lg:w-[300px]">
          <UserChip
            user={user}
            onProfile={() => setModal('profile')}
            onSecurity={() => setModal('security')}
          />
        </aside>
        <div className="h-full min-h-0 w-full min-w-0 flex-1">
          <EmptyChat
            threads={visibleThreads}
            messages={messages}
            connection={connection}
            connectionDetail={connectionDetail}
            loading={chatsLoading}
            onRetry={retryConnection}
            onOpenSettings={() => navigate('settings')}
            onOpenThread={openThread}
            onNewThread={newThread}
            onAddUser={() => navigate('addUser')}
            onCreateGroup={createGroup}
            headerUserButton={
              layout.width < 768 ? (
                <UserAvatarButton
                  user={user}
                  onProfile={() => setModal('profile')}
                  className="h-11 w-11"
                />
              ) : null
            }
          />
        </div>
      </div>
    )
  }

  return (
    <>
      {notice && !offline && (
        <div
          aria-live="polite"
          className="fixed inset-x-0 top-0 z-[59] bg-soft-blush px-4 py-2 text-center text-[13px] text-warm-charcoal shadow-soft"
        >
          {notice}{' '}
          <button
            type="button"
            onClick={() => setNotice('')}
            className="font-bold text-deep-rose underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-heart-pink"
          >
            OK
          </button>
        </div>
      )}
      {offline && (
        <div className="fixed inset-x-0 top-0 z-[60] bg-soft-blush px-4 py-2 text-center text-[13px] text-warm-charcoal shadow-soft">
          You're offline right now. Your message will send when you're back.
        </div>
      )}
      {screenView}
      {callMinimized && call.state !== 'idle' && (
        <button
          type="button"
          onClick={() => setCallMinimized(false)}
          className="fixed bottom-[calc(0.75rem+env(safe-area-inset-bottom,0px))] left-1/2 z-[58] -translate-x-1/2 rounded-full bg-heart-pink px-5 py-2 text-sm font-bold text-white shadow-soft"
        >
          Back to call
        </button>
      )}
      {exitToast && (
        <div
          role="status"
          className="fixed bottom-[calc(1rem+env(safe-area-inset-bottom,0px))] left-1/2 z-[61] -translate-x-1/2 rounded-full border border-heart-pink bg-warm-cream px-4 py-2 text-[13px] font-semibold text-warm-charcoal shadow-soft"
        >
          Press back again to exit
        </div>
      )}
      {modal === 'profile' && (
        <ProfileModal
          user={user}
          onClose={() => setModal(null)}
          onSave={saveProfile}
        />
      )}
      {modal === 'security' && (
        <SecurityModal
          devices={devices}
          onClose={() => setModal(null)}
          onRevoke={revokeDevice}
          onSignOut={() => signOut('', 'security:signout')}
        />
      )}
      <CallScreens
        snapshot={call}
        minimized={callMinimized}
        onAcceptVoice={() => void callManager.acceptAs('voice')}
        onAcceptVideo={() => void callManager.acceptAs('video')}
        onReject={() => callManager.reject()}
        onHangup={() => callManager.hangup()}
        onRetry={() => void callManager.retry()}
        onToggleMic={() => callManager.toggleMic()}
        onToggleCamera={() => callManager.toggleCamera()}
        onSwitchCamera={() => void callManager.switchCamera()}
        onSendFeeling={(feeling) => callManager.sendFeeling(feeling)}
        onBackToChat={() => callManager.reset()}
        feelingToast={callFeelingToast}
      />
    </>
  )
}
