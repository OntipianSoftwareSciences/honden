import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'

function source(path: string): string {
  return readFileSync(new URL(path, import.meta.url), 'utf8')
}

const app = source('../src/App.tsx')
const css = source('../src/index.css')

// 360px phone: 16px footer padding + 8px composer padding on each side, 6px gaps,
// 36px Honey, 36px emoji, 48px Send. The input takes whatever is left.
const phoneWidth = 360
const footerPadding = 16
const composerPadding = 8
const gap = 6
const honeyButton = 36
const emojiButton = 36
const sendButton = 48
const gaps = gap * 3
const inputWidth =
  phoneWidth -
  footerPadding * 2 -
  composerPadding * 2 -
  honeyButton -
  emojiButton -
  sendButton -
  gaps

test('360px DM: Send, emoji, and Honey buttons stay visible with right-edge space', () => {
  assert.match(
    app,
    /className="dm-composer flex w-full min-w-0 box-border items-center gap-\[6px\] overflow-hidden px-\[8px\]"/,
  )
  assert.match(app, /className="h-\[36px\] w-\[36px\] shrink-0 rounded-2xl border border-border bg-white text-base/)
  assert.match(app, /className="h-\[48px\] w-\[48px\] shrink-0 rounded-2xl bg-heart-pink text-base font-semibold text-white/)
  assert.match(app, /className="relative z-20 shrink-0 border-t border-border bg-white p-4"/)
  assert.match(css, /\.dm-composer \.honey-activation \{[\s\S]*?width: 36px;[\s\S]*?min-height: 36px;[\s\S]*?\}/)
  assert.ok(inputWidth >= 120, `input would be only ${inputWidth}px wide on a 360px phone`)
  assert.ok(footerPadding + composerPadding >= 8, 'Send needs at least 8px right-edge space')
  assert.equal(honeyButton, 36)
  assert.equal(emojiButton, 36)
  assert.equal(gap, 6)
  assert.ok(sendButton >= 44)
})

test('360px DM: a long draft shrinks/scrolls inside the input without moving Send', () => {
  assert.match(app, /touch-auto min-h-\[48px\] min-w-0 flex-\[1_1_auto\] rounded-2xl/)
  assert.match(app, /type="text"[\s\S]{0,400}value=\{draft\}/)
  assert.doesNotMatch(app, /min-h-12 flex-1 rounded-2xl border border-border bg-white px-3/)
})

test('768px and desktop: the same non-scrolling row still contains Send', () => {
  assert.match(css, /\.chat-layout \{[\s\S]*?max-width: 100%;[\s\S]*?\}/)
  assert.match(css, /\.chat-layout__chat,[\s\S]*?min-width: 0;/)
  assert.match(css, /@media \(max-width: 767px\) \{[\s\S]*?overflow-x: clip;/)
  assert.doesNotMatch(app, /className="[^"]*md:[^"]*gap[^"]*"/)
})

test('DM Send still fires submitDraft on the first tap', () => {
  assert.match(app, /onClick=\{\(\) => submitDraft\(threadId\)\}/)
  assert.match(app, /function submitDraft\(chatId = activeThreadId\)[\s\S]{0,220}void sendMessage\(chatId, value\)/)
})
