import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { decryptText, deriveSharedKey, encryptText, createIdentity } from '../src/crypto/e2ee'
import {
  ARTIST_SYNTHS,
  MAX_PRESET_BYTES,
  OWN_KO_FI_URL,
  PRESET_BAD_TYPE_MESSAGE,
  PRESET_TOO_BIG_MESSAGE,
  decodeMomentPayload,
  encodeMomentPayload,
  presetExtensions,
  validateArtistPreset,
} from '../src/net/artistShare'
import HoneyMoments from '../src/screens/HoneyMoments'
import type { ArtistShare, HoneyMoment } from '../src/types'

const presetBytes = Buffer.from('honey-preset-bytes')
const presetBase64 = presetBytes.toString('base64')
const presetShare: ArtistShare = {
  artistName: '@sukar3tto',
  title: 'Honey Drums',
  presetName: 'Honey Drums',
  preset: {
    synth: 'Vital',
    name: 'honey.vital',
    size: presetBytes.length,
    dataUrl: `data:application/octet-stream;base64,${presetBase64}`,
  },
}

function source(path: string): string {
  return readFileSync(new URL(path, import.meta.url), 'utf8')
}

function render(moments: HoneyMoment[]): string {
  return renderToStaticMarkup(
    createElement(HoneyMoments, {
      threadName: '#honey-den',
      moments,
      ownUsername: 'sukar3tto',
      creating: false,
      onCreateChange: () => undefined,
      onBack: () => undefined,
      onCreate: async () => null,
      onDelete: async () => undefined,
      onHeart: () => undefined,
    }),
  )
}

function moment(artist: ArtistShare): HoneyMoment {
  return {
    id: 'preset-moment-1',
    threadId: '#honey-den',
    sender: 'sukar3tto',
    createdAt: '2026-01-01T00:00:00.000Z',
    description: 'Found this patch',
    artist,
    koFiUrl: OWN_KO_FI_URL,
    heartedByMe: false,
  }
}

test('composer offers exactly Vital, Serum 1, and Serum 2 before upload', () => {
  assert.deepEqual(ARTIST_SYNTHS, ['Vital', 'Serum 1', 'Serum 2'])
  const composer = source('../src/screens/HoneyMoments.tsx')
  assert.match(composer, /aria-label="Preset synth"/)
  assert.match(composer, /ARTIST_SYNTHS\.map/)
  assert.match(composer, /disabled=\{!synth\}/)
  assert.match(composer, /accept=\{presetInputAccept\(synth\)\}/)
  assert.match(composer, /Choose preset file/)
  assert.match(composer, /presetFile\.name\} · \{synth\} · \{formatAudioSize\(presetFile\.size\)\}/)
  assert.match(composer, />\s*Remove\s*<\/button>/)
})

test('accepted preset files match the chosen synth', () => {
  assert.deepEqual(presetExtensions('Vital'), ['vital'])
  assert.deepEqual(presetExtensions('Serum 1'), ['fxp'])
  assert.deepEqual(presetExtensions('Serum 2'), ['fxp', 'serumpreset'])
  assert.equal(validateArtistPreset({ synth: 'Vital', name: 'patch.VITAL', size: 1024 }), null)
  assert.equal(validateArtistPreset({ synth: 'Serum 1', name: 'patch.fxp', size: 1024 }), null)
  assert.equal(validateArtistPreset({ synth: 'Serum 2', name: 'patch.FXP', size: 1024 }), null)
  assert.equal(validateArtistPreset({ synth: 'Serum 2', name: 'patch.SerumPreset', size: 1024 }), null)
})

test('files over 5 MB show the exact too-big message and are not encoded', () => {
  assert.equal(PRESET_TOO_BIG_MESSAGE, 'That preset is too big — try a file under 5 MB')
  assert.equal(
    validateArtistPreset({ synth: 'Vital', name: 'huge.vital', size: MAX_PRESET_BYTES + 1 }),
    PRESET_TOO_BIG_MESSAGE,
  )
  assert.equal(
    encodeMomentPayload({
      description: 'too big',
      artist: {
        ...presetShare,
        preset: { ...presetShare.preset!, size: MAX_PRESET_BYTES + 1 },
      },
    }),
    null,
  )
})

test('wrong synth extension shows the exact mismatch message and is not encoded', () => {
  assert.equal(PRESET_BAD_TYPE_MESSAGE, "That file doesn't match Vital / Serum 1 / Serum 2 — pick the right synth")
  assert.equal(validateArtistPreset({ synth: 'Vital', name: 'patch.fxp', size: 1024 }), PRESET_BAD_TYPE_MESSAGE)
  assert.equal(validateArtistPreset({ synth: 'Serum 1', name: 'patch.vital', size: 1024 }), PRESET_BAD_TYPE_MESSAGE)
  assert.equal(
    encodeMomentPayload({
      description: 'wrong synth',
      artist: {
        ...presetShare,
        preset: { ...presetShare.preset!, synth: 'Serum 1', name: 'patch.vital' },
      },
    }),
    null,
  )
})

test('S21 preset upload uses the native ContentResolver picker in preset mode', () => {
  const nativePicker = source('../tauri-plugin-honden-fcm/android/src/main/java/com/honden/fcm/HondenFcmPlugin.kt')
  assert.match(nativePicker, /kind == "preset"/)
  assert.match(nativePicker, /MAX_PRESET_BYTES/)
  assert.match(nativePicker, /serumpreset/)
  assert.match(nativePicker, /choose a vital or fxp preset/)
  assert.match(nativePicker, /readBytes\(uri, maxBytes\)/)

  const picker = source('../src/net/momentPicker.ts')
  assert.match(picker, /'media' \| 'audio' \| 'preset'/)
  assert.match(picker, /plugin:honden-fcm\|pick_moment_media/)
  assert.match(source('../src/screens/HoneyMoments.tsx'), /pickMomentFile\('preset'\)/)
})

test('posted preset is encrypted, badged, and downloads the exact file bytes', async () => {
  const sender = await createIdentity()
  const recipient = await createIdentity()
  const senderKey = await deriveSharedKey(sender.privateKey, recipient.publicKey)
  const recipientKey = await deriveSharedKey(recipient.privateKey, sender.publicKey)
  const payload = encodeMomentPayload({ description: 'Found this patch', artist: presetShare })
  assert.ok(payload)

  const decoded = decodeMomentPayload(await decryptText(await encryptText(payload, senderKey), recipientKey))
  assert.deepEqual(decoded?.artist, presetShare)

  const markup = render([moment(presetShare)])
  assert.match(markup, /🎵/)
  assert.match(markup, /font-size:24px/)
  assert.match(markup, /Honey Drums/)
  assert.match(markup, />Vital<\/span>/)
  assert.ok(markup.includes(`download="honey.vital"`))
  assert.ok(markup.includes(`href="data:application/octet-stream;base64,${presetBase64}"`))
  assert.match(markup, />Download</)
  assert.doesNotMatch(markup, /<audio/)
  assert.doesNotMatch(markup, /aria-label="Play"/)
})
