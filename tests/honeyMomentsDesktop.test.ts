import assert from 'node:assert/strict'
import test from 'node:test'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import HoneyMoments from '../src/screens/HoneyMoments'
import type { HoneyMoment } from '../src/types'

function phoebeMoment(): HoneyMoment {
  return {
    id: 'phoebe-nov-27',
    threadId: '#honey-den',
    sender: 'phoebe',
    createdAt: '2026-11-27T18:00:00.000Z',
    description: 'A whole drawing',
    mediaKind: 'image',
    mediaDataUrl: 'data:image/png;base64,AAAA',
    heartedByMe: false,
  }
}

function render(ownUsername = 'phoebe'): string {
  return renderToStaticMarkup(
    createElement(HoneyMoments, {
      threadName: '#honey-den',
      moments: [phoebeMoment()],
      ownUsername,
      creating: false,
      onCreateChange: () => undefined,
      onBack: () => undefined,
      onCreate: async () => null,
      onDelete: async () => undefined,
      onHeart: () => undefined,
    }),
  )
}

test('desktop feed is a centered 640px column with the glowing header intact', () => {
  const markup = render()
  assert.match(markup, /md:mx-auto md:w-full md:max-w-\[640px\]/)
  assert.match(markup, /honey-activation/)
  assert.match(markup, />New Moment</)
  assert.match(markup, /🍯/)
})

test('desktop Moment shows the whole image with heart and Delete fully below it', () => {
  const markup = render()
  assert.match(markup, /md:max-w-\[640px\] md:pb-5/)
  assert.match(markup, /max-h-\[60vh\][^"]*object-cover md:max-h-\[480px\] md:object-contain/)
  assert.match(markup, /rounded-2xl/)
  assert.match(markup, /<button[^>]*aria-label="Heart this moment"[^>]*md:mt-4/)
  assert.match(markup, />Delete</)
})

test('phone layout keeps its full-width feed, cropped preview rules, and 12px heart gap', () => {
  const markup = render('someone-else')
  assert.match(markup, /class="touch-scroll min-h-0 flex-1 overflow-y-auto p-4 /)
  assert.match(markup, /max-h-\[60vh\][^"]*object-cover/)
  assert.match(markup, /mt-3[^"]*min-h-11 min-w-11/)

  // Every new desktop constraint is md:-prefixed; nothing unprefixed leaks to phones.
  assert.equal((markup.match(/md:max-w-\[640px\]/g) ?? []).length, 2)
  assert.equal((markup.match(/max-w-\[640px\]/g) ?? []).length, 2)
  assert.equal((markup.match(/md:max-h-\[480px\]/g) ?? []).length, 1)
  assert.equal((markup.match(/max-h-\[480px\]/g) ?? []).length, 1)
  assert.equal((markup.match(/md:object-contain/g) ?? []).length, 1)
  assert.equal((markup.match(/object-contain/g) ?? []).length, 1)
})
