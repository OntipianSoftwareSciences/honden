import { useEffect, useMemo, useRef, useState } from 'react'
import { clampSeekTime, formatAudioTime, toggleAudio } from '../net/audioPlayer'
import { logToAndroid } from '../net/androidLog'
import {
  AUDIO_BAD_TYPE_MESSAGE,
  AUDIO_TOO_BIG_MESSAGE,
  ARTIST_SYNTHS,
  MAX_AUDIO_BYTES,
  MAX_PRESET_BYTES,
  normalizeKoFiUrl,
  normalizeSongUrl,
  PRESET_BAD_TYPE_MESSAGE,
  PRESET_TOO_BIG_MESSAGE,
  presetExtensions,
  validateArtistAudio,
  validateArtistPreset,
} from '../net/artistShare'
import { isAndroidRuntime, momentDetail, momentDetailsFrom, pickMomentFile } from '../net/momentPicker'
import type { ArtistAudio, ArtistShare, ArtistSynth, HoneyMoment } from '../types'

type Props = {
  threadName: string
  moments: HoneyMoment[]
  ownUsername: string
  onBack: () => void
  onCreate: (input: {
    description: string
    file?: File
    scheme?: string
    artist?: ArtistShare
    audio?: { file: File; scheme?: string }
    preset?: { file: File; scheme?: string; synth: ArtistSynth }
  }) => Promise<string | null>
  onDelete: (id: string) => Promise<void>
  onHeart: (id: string) => void
}

const MAX_DESC = 200
const MAX_IMAGE_BYTES = 10 * 1024 * 1024
const MAX_VIDEO_BYTES = 50 * 1024 * 1024
const MAX_VIDEO_SECONDS = 30

function formatDate(value: string): string {
  const time = new Date(value).getTime()
  if (!Number.isFinite(time)) return ''
  return new Date(time).toLocaleString([], { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })
}

async function videoDuration(file: File): Promise<number> {
  const url = URL.createObjectURL(file)
  try {
    const duration = await new Promise<number>((resolve, reject) => {
      const video = document.createElement('video')
      video.preload = 'metadata'
      video.onloadedmetadata = () => resolve(video.duration)
      video.onerror = () => reject(new Error('Could not read video'))
      video.src = url
    })
    return duration
  } finally {
    URL.revokeObjectURL(url)
  }
}

export function formatAudioSize(bytes: number): string {
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
  if (bytes >= 1024) return `${Math.round(bytes / 1024)} KB`
  return `${bytes} B`
}

function presetInputAccept(synth: ArtistSynth | ''): string {
  return synth ? presetExtensions(synth).map((extension) => `.${extension}`).join(',') : '.vital,.fxp,.serumpreset'
}

function heartButtonClass(moment: HoneyMoment): string {
  const shell = moment.heartedByMe
    ? 'border-heart-pink bg-soft-blush'
    : 'border-border hover:bg-soft-blush'
  const text = moment.artist
    ? 'gap-1 text-[16px] text-heart-pink'
    : moment.heartedByMe
      ? 'text-sm text-heart-pink'
      : 'text-sm text-soft-grey'
  return `mt-3 inline-flex min-h-11 min-w-11 items-center justify-center rounded-full border px-4 font-bold transition md:mt-4 ${shell} ${text}`
}

function ArtistAudioPlayer({ audio }: { audio: ArtistAudio }) {
  const audioRef = useRef<HTMLAudioElement | null>(null)
  const [playing, setPlaying] = useState(false)
  const [current, setCurrent] = useState(0)
  const [duration, setDuration] = useState(0)
  const [failed, setFailed] = useState(false)

  function seek(value: number) {
    const node = audioRef.current
    if (!node) return
    const next = clampSeekTime(value, duration)
    node.currentTime = next
    setCurrent(next)
  }

  async function toggle() {
    const node = audioRef.current
    if (!node) return
    setPlaying(await toggleAudio(node))
  }

  return (
    <div className="mt-2 rounded-xl border border-border bg-white p-3">
      <audio
        ref={audioRef}
        src={audio.dataUrl}
        preload="metadata"
        onLoadedMetadata={(event) => setDuration(Number.isFinite(event.currentTarget.duration) ? event.currentTarget.duration : 0)}
        onTimeUpdate={(event) => setCurrent(event.currentTarget.currentTime)}
        onPlay={() => setPlaying(true)}
        onPause={() => setPlaying(false)}
        onEnded={() => setPlaying(false)}
        onError={() => setFailed(true)}
      />
      <div className="flex items-center gap-3">
        <button
          type="button"
          aria-label={playing ? 'Pause' : 'Play'}
          onClick={() => void toggle()}
          className="min-h-11 min-w-11 shrink-0 rounded-xl bg-heart-pink px-4 text-sm font-bold text-white transition hover:bg-deep-rose"
        >
          {playing ? 'Pause' : 'Play'}
        </button>
        <input
          type="range"
          aria-label="Seek audio"
          min={0}
          max={duration || 0}
          step={0.1}
          value={clampSeekTime(current, duration)}
          onChange={(event) => seek(Number(event.target.value))}
          className="min-h-11 min-w-0 flex-1 accent-heart-pink"
        />
      </div>
      <div className="mt-1 flex justify-between text-[12px] text-soft-grey">
        <span>{formatAudioTime(current)}</span>
        <span>{formatAudioTime(duration)}</span>
      </div>
      {failed && <p className="mt-1 text-xs text-deep-rose">Could not play this audio.</p>}
      <p className="mt-1 truncate text-[11px] text-soft-grey">{audio.name} · {formatAudioSize(audio.size)}</p>
    </div>
  )
}

export default function HoneyMoments({
  threadName,
  moments,
  ownUsername,
  onBack,
  onCreate,
  onDelete,
  onHeart,
}: Props) {
  const [creating, setCreating] = useState(false)
  const [description, setDescription] = useState('')
  const [file, setFile] = useState<File | null>(null)
  const [scheme, setScheme] = useState('unknown')
  const [previewUrl, setPreviewUrl] = useState('')
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const [mode, setMode] = useState<'media' | 'artist'>('media')
  const [artistName, setArtistName] = useState('')
  const [title, setTitle] = useState('')
  const [shareKind, setShareKind] = useState<'song' | 'preset' | 'audio'>('song')
  const [songUrl, setSongUrl] = useState('')
  const [presetName, setPresetName] = useState('')
  const [audioFile, setAudioFile] = useState<File | null>(null)
  const [audioScheme, setAudioScheme] = useState('unknown')
  const [synth, setSynth] = useState<ArtistSynth | ''>('')
  const [presetFile, setPresetFile] = useState<File | null>(null)
  const [presetScheme, setPresetScheme] = useState('unknown')
  const fileInputRef = useRef<HTMLInputElement | null>(null)
  const audioInputRef = useRef<HTMLInputElement | null>(null)
  const presetInputRef = useRef<HTMLInputElement | null>(null)

  useEffect(() => {
    if (!file) {
      setPreviewUrl('')
      return
    }
    const url = URL.createObjectURL(file)
    setPreviewUrl(url)
    return () => URL.revokeObjectURL(url)
  }, [file])

  const ordered = useMemo(
    () => [...moments].sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id)),
    [moments],
  )

  async function pickFile(next: File | null, sourceScheme = 'unknown') {
    setError('')
    if (!next) {
      setFile(null)
      setScheme('unknown')
      return
    }
    const type = next.type || ''
    const info = momentDetailsFrom(next, sourceScheme)
    const isImage = type.startsWith('image/') || /\.(png|jpe?g|gif|webp|heic|heif|bmp)$/i.test(next.name)
    const isVideo = type.startsWith('video/') || /\.(mp4|mov|webm|m4v|3gp)$/i.test(next.name)
    console.info('[moment] picked file', { ...info, kind: isImage ? 'image' : isVideo ? 'video' : 'unknown' })
    if (!isImage && !isVideo) {
      setError(`Choose an image or a video. (${momentDetail(info)})`)
      return
    }
    if (next.size <= 0) {
      const detail = momentDetail(info, 'ValidationError: selected file has size 0')
      logToAndroid(`HonDen moment read failed: ${detail}`)
      setError(`Could not read that file (${detail}). Try a different one.`)
      return
    }
    if (isImage && next.size > MAX_IMAGE_BYTES) {
      setError('That image is too big. Images can be up to 10 MB.')
      return
    }
    if (isVideo) {
      if (next.size > MAX_VIDEO_BYTES) {
        setError('That video is too big. Videos can be up to 50 MB.')
        return
      }
      try {
        const duration = await videoDuration(next)
        if (duration > MAX_VIDEO_SECONDS + 0.25) {
          setError('That video is too long. Videos can be up to 30 seconds.')
          return
        }
      } catch (error) {
        const detail = momentDetail(info, error)
        logToAndroid(`HonDen moment read failed: ${detail}`)
        setError(`Could not read that video (${detail}). Try a different one.`)
        return
      }
    }
    setFile(next)
    setScheme(sourceScheme)
  }

  async function chooseMedia() {
    setError('')
    if (!isAndroidRuntime()) {
      fileInputRef.current?.click()
      return
    }
    try {
      const picked = await pickMomentFile()
      if (!picked) return
      await pickFile(picked.file, picked.scheme)
    } catch (error) {
      const detail = error instanceof Error ? error.message : momentDetail({ type: '', size: 0, scheme: 'unknown' }, error)
      logToAndroid(`HonDen moment picker failed: ${detail}`)
      setError(`Could not read that file (${detail}). Try a different one.`)
    }
  }

  async function pickAudioFile(next: File | null, sourceScheme = 'unknown') {
    setError('')
    if (!next) {
      setAudioFile(null)
      setAudioScheme('unknown')
      return
    }
    const invalid = validateArtistAudio(next)
    if (invalid) {
      setError(invalid)
      return
    }
    setAudioFile(next)
    setAudioScheme(sourceScheme)
    setSongUrl('')
    setPresetName('')
  }

  async function chooseAudio() {
    setError('')
    if (!isAndroidRuntime()) {
      audioInputRef.current?.click()
      return
    }
    try {
      // Same native ContentResolver picker that fixed gallery reads, now in audio mode.
      const picked = await pickMomentFile('audio')
      if (!picked) return
      await pickAudioFile(picked.file, picked.scheme)
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error)
      const sizeMatch = detail.match(/size=(\d+)/)
      if (/larger than 50 MB/i.test(detail) || (sizeMatch && Number(sizeMatch[1]) > MAX_AUDIO_BYTES)) {
        setError(AUDIO_TOO_BIG_MESSAGE)
      } else if (/unsupported file type|choose an \.mp3 or \.wav/i.test(detail)) {
        setError(AUDIO_BAD_TYPE_MESSAGE)
      } else {
        setError(`Could not read that file (${detail}). Try a different one.`)
      }
    }
  }

  function pickPresetFile(next: File | null, sourceScheme = 'unknown') {
    setError('')
    if (!next) {
      setPresetFile(null)
      setPresetScheme('unknown')
      return
    }
    const invalid = validateArtistPreset({ synth, name: next.name, size: next.size })
    if (invalid) {
      setError(invalid)
      return
    }
    setPresetFile(next)
    setPresetScheme(sourceScheme)
    setSongUrl('')
    setAudioFile(null)
  }

  async function choosePreset() {
    setError('')
    if (!synth) {
      setError('Pick Vital, Serum 1, or Serum 2 first.')
      return
    }
    if (!isAndroidRuntime()) {
      presetInputRef.current?.click()
      return
    }
    try {
      // Same native ContentResolver picker that fixed gallery reads, now in preset mode.
      const picked = await pickMomentFile('preset')
      if (!picked) return
      pickPresetFile(picked.file, picked.scheme)
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error)
      const sizeMatch = detail.match(/size=(\d+)/)
      if (/larger than 5 MB/i.test(detail) || (sizeMatch && Number(sizeMatch[1]) > MAX_PRESET_BYTES)) {
        setError(PRESET_TOO_BIG_MESSAGE)
      } else if (/unsupported file type|doesn't match|choose a vital|choose an \.fxp/i.test(detail)) {
        setError(PRESET_BAD_TYPE_MESSAGE)
      } else {
        setError(`Could not read that file (${detail}). Try a different one.`)
      }
    }
  }

  async function submit() {
    const text = description.trim()
    if (text.length > MAX_DESC) {
      setError('Description can be up to 200 characters.')
      return
    }
    setBusy(true)
    setError('')

    if (mode === 'artist') {
      const song = shareKind === 'song' ? normalizeSongUrl(songUrl) : null
      const preset = shareKind === 'preset' ? presetName.trim() : ''
      const presetReady = Boolean(preset && synth && presetFile)
      const hasAudio = shareKind === 'audio' && Boolean(audioFile)
      const choices = (song ? 1 : 0) + (presetReady ? 1 : 0) + (hasAudio ? 1 : 0)
      if (!artistName.trim() || !title.trim() || choices !== 1) {
        setBusy(false)
        setError('Add an artist name, a title, and one song link, preset name + synth + file, or audio file.')
        return
      }
      const artist: ArtistShare = {
        artistName: artistName.trim(),
        title: title.trim(),
        ...(song ? { songUrl: song } : {}),
        ...(preset ? { presetName: preset } : {}),
      }
      const postError = await onCreate({
        description: text,
        artist,
        audio: hasAudio && audioFile ? { file: audioFile, scheme: audioScheme } : undefined,
        preset: presetReady && synth && presetFile ? { file: presetFile, scheme: presetScheme, synth } : undefined,
      })
      setBusy(false)
      if (postError) {
        setError(postError)
        return
      }
      setDescription('')
      setArtistName('')
      setTitle('')
      setSongUrl('')
      setPresetName('')
      setSynth('')
      setPresetFile(null)
      setPresetScheme('unknown')
      setAudioFile(null)
      setAudioScheme('unknown')
      setShareKind('song')
      setCreating(false)
      return
    }

    if (!file && !text) {
      setBusy(false)
      setError('Add a photo, a video, or a description first.')
      return
    }
    if (!file) {
      setBusy(false)
      setError('Add one image or one video to post a moment.')
      return
    }
    const postError = await onCreate({ description: text, file, scheme })
    setBusy(false)
    if (postError) {
      setError(postError)
      return
    }
    setDescription('')
    setFile(null)
    setCreating(false)
  }

  return (
    <main className="screen-fade app-safe-bottom flex h-[100dvh] w-full flex-col bg-warm-cream">
      <header className="flex shrink-0 items-center gap-3 border-b border-border bg-white px-4 py-3">
        <button
          type="button"
          onClick={onBack}
          aria-label="Close Honey Moments"
          className="honey-activation shrink-0 text-2xl"
        >
          🍯
        </button>
        <div className="min-w-0 flex-1">
          <h1 className="readable-text font-bold text-warm-charcoal">Honey Moments</h1>
          <p className="truncate text-[12px] text-soft-grey">{threadName}</p>
        </div>
        <button
          type="button"
          onClick={() => { setCreating((v) => !v); setError('') }}
          className="min-h-11 shrink-0 rounded-xl bg-heart-pink px-4 text-sm font-bold text-white transition hover:bg-deep-rose"
        >
          {creating ? 'Close' : 'New Moment'}
        </button>
      </header>

      <section className="touch-scroll min-h-0 flex-1 overflow-y-auto p-4 md:mx-auto md:w-full md:max-w-[640px]">
        {creating && (
          <div className="mb-4 rounded-3xl border border-border bg-white p-4 shadow-soft">
            <p className="mb-3 text-sm font-bold text-pink-ink">New Moment</p>
            <div className="mb-3 flex flex-wrap gap-2" role="group" aria-label="Moment type">
              <button
                type="button"
                onClick={() => { setMode('media'); setError('') }}
                className={`min-h-11 rounded-xl px-4 text-sm font-bold transition ${mode === 'media' ? 'bg-heart-pink text-white' : 'border border-border text-warm-charcoal hover:bg-soft-blush'}`}
              >
                Photo/video
              </button>
              <button
                type="button"
                onClick={() => { setMode('artist'); setError('') }}
                className={`min-h-11 rounded-xl px-4 text-sm font-bold transition ${mode === 'artist' ? 'bg-heart-pink text-white' : 'border border-border text-warm-charcoal hover:bg-soft-blush'}`}
              >
                Artist share
              </button>
            </div>
            {mode === 'media' ? (
              <>
                <input
                  ref={fileInputRef}
                  type="file"
                  accept="image/*,video/*"
                  className="hidden"
                  onChange={(e) => void pickFile(e.target.files?.[0] ?? null)}
                />
                <div className="flex flex-wrap gap-2">
                  <button
                    type="button"
                    onClick={() => void chooseMedia()}
                    className="min-h-11 rounded-xl border border-border px-4 text-sm font-bold text-warm-charcoal hover:bg-soft-blush"
                  >
                    {file ? 'Change photo/video' : 'Add photo/video'}
                  </button>
                  {file && (
                    <button
                      type="button"
                      onClick={() => { setFile(null); setScheme('unknown'); if (fileInputRef.current) fileInputRef.current.value = '' }}
                      className="min-h-11 rounded-xl border border-border px-4 text-sm font-bold text-soft-grey hover:bg-soft-blush"
                    >
                      Remove
                    </button>
                  )}
                </div>
                {previewUrl && file && (file.type.startsWith('image/') || /\.(png|jpe?g|gif|webp|heic|heif|bmp)$/i.test(file.name)) && (
                  <img src={previewUrl} alt="Moment preview" className="mt-3 max-h-72 w-full rounded-2xl object-cover" />
                )}
                {previewUrl && file && (file.type.startsWith('video/') || /\.(mp4|mov|webm|m4v|3gp)$/i.test(file.name)) && (
                  <video src={previewUrl} controls className="mt-3 max-h-72 w-full rounded-2xl bg-black" />
                )}
              </>
            ) : (
              <div className="space-y-3">
                <label className="block">
                  <span className="mb-1 block text-sm font-semibold text-warm-charcoal">Artist name</span>
                  <input
                    value={artistName}
                    onChange={(e) => setArtistName(e.target.value)}
                    maxLength={80}
                    placeholder="@artist or band"
                    className="w-full rounded-xl border border-border bg-warm-cream px-3 py-2 text-base text-warm-charcoal outline-none focus:border-heart-pink"
                  />
                </label>
                <label className="block">
                  <span className="mb-1 block text-sm font-semibold text-warm-charcoal">Title</span>
                  <input
                    value={title}
                    onChange={(e) => setTitle(e.target.value)}
                    maxLength={120}
                    placeholder="Song or preset title"
                    className="w-full rounded-xl border border-border bg-warm-cream px-3 py-2 text-base text-warm-charcoal outline-none focus:border-heart-pink"
                  />
                </label>
                <div>
                  <span className="mb-2 block text-sm font-semibold text-warm-charcoal">Share a song, a preset, or audio</span>
                  <div className="flex flex-wrap gap-2" role="group" aria-label="Artist share type">
                    <button
                      type="button"
                      onClick={() => setShareKind('song')}
                      className={`min-h-11 rounded-xl px-4 text-sm font-bold transition ${shareKind === 'song' ? 'bg-warm-amber text-warm-charcoal' : 'border border-border text-warm-charcoal hover:bg-soft-blush'}`}
                    >
                      Song link
                    </button>
                    <button
                      type="button"
                      onClick={() => setShareKind('preset')}
                      className={`min-h-11 rounded-xl px-4 text-sm font-bold transition ${shareKind === 'preset' ? 'bg-warm-amber text-warm-charcoal' : 'border border-border text-warm-charcoal hover:bg-soft-blush'}`}
                    >
                      Preset file
                    </button>
                    <button
                      type="button"
                      onClick={() => setShareKind('audio')}
                      className={`min-h-11 rounded-xl px-4 text-sm font-bold transition ${shareKind === 'audio' ? 'bg-warm-amber text-warm-charcoal' : 'border border-border text-warm-charcoal hover:bg-soft-blush'}`}
                    >
                      Upload audio
                    </button>
                  </div>
                </div>
                <input
                  ref={audioInputRef}
                  type="file"
                  accept=".mp3,.wav,audio/mpeg,audio/mp3,audio/wav,audio/x-wav,audio/wave"
                  className="hidden"
                  onChange={(e) => void pickAudioFile(e.target.files?.[0] ?? null, 'web')}
                />
                {shareKind === 'song' ? (
                  <label className="block">
                    <span className="mb-1 block text-sm font-semibold text-warm-charcoal">Song link</span>
                    <input
                      type="url"
                      value={songUrl}
                      onChange={(e) => { setSongUrl(e.target.value); if (e.target.value) setAudioFile(null) }}
                      maxLength={500}
                      placeholder="https://..."
                      className="w-full rounded-xl border border-border bg-warm-cream px-3 py-2 text-base text-warm-charcoal outline-none focus:border-heart-pink"
                    />
                  </label>
                ) : shareKind === 'preset' ? (
                  <div className="space-y-3">
                    <label className="block">
                      <span className="mb-1 block text-sm font-semibold text-warm-charcoal">Preset name</span>
                      <input
                        value={presetName}
                        onChange={(e) => { setPresetName(e.target.value); if (e.target.value) setAudioFile(null) }}
                        maxLength={120}
                        placeholder="e.g. Honey Drums"
                        className="w-full rounded-xl border border-border bg-warm-cream px-3 py-2 text-base text-warm-charcoal outline-none focus:border-heart-pink"
                      />
                    </label>
                    <div>
                      <span className="mb-2 block text-sm font-semibold text-warm-charcoal">Synth</span>
                      <div className="flex flex-wrap gap-2" role="group" aria-label="Preset synth">
                        {ARTIST_SYNTHS.map((option) => (
                          <button
                            key={option}
                            type="button"
                            aria-pressed={synth === option}
                            onClick={() => {
                              setSynth(option)
                              setPresetFile(null)
                              setPresetScheme('unknown')
                              setError('')
                            }}
                            className={`min-h-11 rounded-xl px-4 text-sm font-bold transition ${synth === option ? 'bg-heart-pink text-white' : 'border border-border text-warm-charcoal hover:bg-soft-blush'}`}
                          >
                            {option}
                          </button>
                        ))}
                      </div>
                    </div>
                    <input
                      ref={presetInputRef}
                      type="file"
                      accept={presetInputAccept(synth)}
                      className="hidden"
                      onChange={(e) => pickPresetFile(e.target.files?.[0] ?? null, 'web')}
                    />
                    <div>
                      <div className="flex flex-wrap gap-2">
                        <button
                          type="button"
                          disabled={!synth}
                          onClick={() => void choosePreset()}
                          className="min-h-11 rounded-xl border border-border px-4 text-sm font-bold text-warm-charcoal hover:bg-soft-blush disabled:opacity-60"
                        >
                          Choose preset file
                        </button>
                        {presetFile && (
                          <button
                            type="button"
                            onClick={() => {
                              setPresetFile(null)
                              setPresetScheme('unknown')
                              if (presetInputRef.current) presetInputRef.current.value = ''
                            }}
                            className="min-h-11 rounded-xl border border-border px-4 text-sm font-bold text-soft-grey hover:bg-soft-blush"
                          >
                            Remove
                          </button>
                        )}
                      </div>
                      {presetFile ? (
                        <p className="mt-2 truncate text-sm text-warm-charcoal">
                          {presetFile.name} · {synth} · {formatAudioSize(presetFile.size)}
                        </p>
                      ) : (
                        <p className="mt-2 text-[12px] text-soft-grey">
                          Pick a synth first, then choose a .vital, .fxp, or .SerumPreset file up to 5 MB.
                        </p>
                      )}
                    </div>
                  </div>
                ) : (
                  <div>
                    <div className="flex flex-wrap gap-2">
                      <button
                        type="button"
                        onClick={() => void chooseAudio()}
                        className="min-h-11 rounded-xl border border-border px-4 text-sm font-bold text-warm-charcoal hover:bg-soft-blush"
                      >
                        Upload audio
                      </button>
                      {audioFile && (
                        <button
                          type="button"
                          onClick={() => { setAudioFile(null); setAudioScheme('unknown'); if (audioInputRef.current) audioInputRef.current.value = '' }}
                          className="min-h-11 rounded-xl border border-border px-4 text-sm font-bold text-soft-grey hover:bg-soft-blush"
                        >
                          Remove
                        </button>
                      )}
                    </div>
                    {audioFile ? (
                      <p className="mt-2 truncate text-sm text-warm-charcoal">{audioFile.name} · {formatAudioSize(audioFile.size)}</p>
                    ) : (
                      <p className="mt-2 text-[12px] text-soft-grey">Only .mp3 or .wav, up to 50 MB.</p>
                    )}
                  </div>
                )}
              </div>
            )}
            <label className="mt-3 block">
              <span className="mb-1 block text-sm font-semibold text-warm-charcoal">Description</span>
              <textarea
                value={description}
                onChange={(e) => setDescription(e.target.value.slice(0, MAX_DESC + 1))}
                rows={3}
                maxLength={MAX_DESC}
                placeholder="Add a little description..."
                className="w-full rounded-xl border border-border bg-warm-cream px-3 py-2 text-base text-warm-charcoal outline-none focus:border-heart-pink"
              />
              <span className="mt-1 block text-right text-[12px] text-soft-grey">{description.length}/{MAX_DESC}</span>
            </label>
            {error && <p className="mb-3 rounded-xl bg-soft-blush px-3 py-2 text-sm text-warm-charcoal">{error}</p>}
            <button
              type="button"
              disabled={busy}
              onClick={() => void submit()}
              className="min-h-11 w-full rounded-xl bg-heart-pink px-4 text-sm font-bold text-white transition hover:bg-deep-rose disabled:opacity-60"
            >
              {busy ? 'Posting...' : 'Post'}
            </button>
          </div>
        )}

        {ordered.length === 0 ? (
          <div className="flex min-h-[50vh] items-center justify-center">
            <div className="max-w-xs rounded-3xl bg-white px-6 py-8 text-center shadow-soft">
              <p className="text-5xl" aria-hidden="true">🐝</p>
              <p className="mt-3 font-semibold text-warm-charcoal">BORK</p>
              <p className="mt-1 text-sm text-soft-grey">No moments yet — add the first honey!</p>
            </div>
          </div>
        ) : (
          <div className="space-y-4">
            {ordered.map((moment) => (
              <article key={moment.id} className="rounded-3xl border border-border bg-white p-4 shadow-soft md:max-w-[640px] md:pb-5">
                <div className="mb-2 flex items-center justify-between gap-2">
                  <div className="min-w-0">
                    <p className="truncate text-sm font-bold text-pink-ink">@{moment.sender}</p>
                    <p className="text-[12px] text-soft-grey">{formatDate(moment.createdAt)}</p>
                  </div>
                  {moment.sender === ownUsername && (
                    <button
                      type="button"
                      onClick={() => void onDelete(moment.id)}
                      className="min-h-11 shrink-0 rounded-xl border border-border px-3 text-sm font-semibold text-soft-grey hover:bg-soft-blush"
                    >
                      Delete
                    </button>
                  )}
                </div>
                {moment.artist ? (
                  <div className="mt-1 rounded-2xl border border-border bg-warm-cream p-3">
                    <p className="text-[11px] font-bold uppercase tracking-wide text-soft-grey">Artist share</p>
                    <p className="mt-1 text-sm font-bold text-pink-ink">{moment.artist.artistName}</p>
                    <p className="mt-1 flex items-center gap-2 text-sm font-bold text-warm-charcoal">
                      <span aria-hidden="true" style={{ fontSize: 24, lineHeight: 1 }}>🎵</span>
                      <span className="min-w-0 truncate">{moment.artist.title}</span>
                    </p>
                    {moment.artist.songUrl ? (
                      <a
                        href={moment.artist.songUrl}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="mt-2 block break-all text-sm text-deep-rose underline"
                      >
                        {moment.artist.songUrl}
                      </a>
                    ) : moment.artist.preset ? (
                      <div className="mt-2 rounded-xl border border-border bg-white p-3">
                        <p className="truncate text-sm font-bold text-warm-charcoal">{moment.artist.presetName}</p>
                        <p className="mt-1 flex flex-wrap items-center gap-2 text-[12px] text-soft-grey">
                          <span className="rounded-full bg-soft-blush px-2 py-1 font-bold text-pink-ink">{moment.artist.preset.synth}</span>
                          <span className="truncate">{moment.artist.preset.name}</span>
                          <span>{formatAudioSize(moment.artist.preset.size)}</span>
                        </p>
                        <a
                          href={moment.artist.preset.dataUrl}
                          download={moment.artist.preset.name}
                          className="mt-3 inline-flex min-h-11 min-w-11 items-center justify-center rounded-xl bg-heart-pink px-4 text-sm font-bold text-white transition hover:bg-deep-rose"
                        >
                          Download
                        </a>
                      </div>
                    ) : moment.artist.audio ? (
                      <ArtistAudioPlayer audio={moment.artist.audio} />
                    ) : (
                      <p className="mt-2 text-sm text-warm-charcoal">Preset: {moment.artist.presetName}</p>
                    )}
                  </div>
                ) : moment.mediaKind === 'image' && moment.mediaDataUrl ? (
                  <img src={moment.mediaDataUrl} alt={moment.description || 'Honey moment'} className="max-h-[60vh] w-full rounded-2xl object-cover md:max-h-[480px] md:object-contain" />
                ) : moment.mediaKind === 'video' && moment.mediaDataUrl ? (
                  <video src={moment.mediaDataUrl} controls className="max-h-[60vh] w-full rounded-2xl bg-black md:max-h-[480px] md:object-contain" />
                ) : null}
                {moment.description && <p className="mt-3 whitespace-pre-wrap text-sm text-warm-charcoal">{moment.description}</p>}
                {moment.artist && normalizeKoFiUrl(moment.koFiUrl) && (
                  <a
                    href={normalizeKoFiUrl(moment.koFiUrl) ?? undefined}
                    target="_blank"
                    rel="noopener noreferrer"
                    aria-label={`Tip $1 to ${moment.artist.artistName} on Ko-fi`}
                    className="mt-3 inline-flex min-h-11 min-w-11 items-center justify-center rounded-xl bg-warm-amber px-4 text-sm font-bold text-warm-charcoal transition hover:bg-heart-pink hover:text-white focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-warm-amber"
                  >
                    Tip $1
                  </a>
                )}
                <button
                  type="button"
                  aria-label={moment.heartedByMe ? 'Remove heart' : 'Heart this moment'}
                  onClick={() => onHeart(moment.id)}
                  className={heartButtonClass(moment)}
                >
                  <span aria-hidden="true">♡</span>
                  {moment.artist && (
                    <span className="text-[16px] font-bold text-heart-pink">{moment.likeCount ?? 0}</span>
                  )}
                </button>
              </article>
            ))}
          </div>
        )}
      </section>
    </main>
  )
}
