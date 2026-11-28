import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { OWN_KO_FI_URL } from '../src/net/artistShare'
import { nextLikeCount, optimisticLikeState, toggleLikeSet } from '../src/net/momentLikes'
import HoneyMoments from '../src/screens/HoneyMoments'
import type { ArtistShare, HoneyMoment } from '../src/types'

const artist: ArtistShare = {
  artistName: '@sukar3tto',
  title: 'Alien',
  songUrl: 'https://music.example/alien',
}

const serverSource = readFileSync(new URL('../server/index.ts', import.meta.url), 'utf8')

function artistMoment(overrides: Partial<HoneyMoment> = {}): HoneyMoment {
  return {
    id: 'alien-moment',
    threadId: '#honey-den',
    sender: 'sukar3tto',
    createdAt: '2026-11-28T18:00:00.000Z',
    description: 'My new track',
    artist,
    koFiUrl: OWN_KO_FI_URL,
    heartedByMe: false,
    likeCount: 0,
    ...overrides,
  }
}

function render(moments: HoneyMoment[], ownUsername = 'sukar3tto'): string {
  return renderToStaticMarkup(
    createElement(HoneyMoments, {
      threadName: '#honey-den',
      moments,
      ownUsername,
      onBack: () => undefined,
      onCreate: async () => null,
      onDelete: async () => undefined,
      onHeart: () => undefined,
    }),
  )
}

test('posting an Artist moment shows ♡ 0, not a hidden count', () => {
  const markup = render([artistMoment()])
  assert.match(markup, /<span aria-hidden="true">♡<\/span><span[^>]*>0<\/span>/)
  assert.match(markup, /text-\[16px\] text-heart-pink/)
  assert.match(markup, /🎵/)
  assert.match(markup, /Tip \$1/)
})

test('liking from @sukar3tto shows ♡ 1 through the authenticated like endpoint', () => {
  const liked = optimisticLikeState(false, 0)
  assert.deepEqual(liked, { heartedByMe: true, likeCount: 1 })

  assert.match(serverSource, /app\.post\('\/api\/moments\/:id\/like', async \(req, res\) =>/)
  assert.match(serverSource, /const viewer = tokenUser\(req\)/)
  assert.match(serverSource, /if \(!moment \|\| !moment\.isArtist\)/)

  const markup = render([artistMoment(liked)])
  assert.match(markup, /<span aria-hidden="true">♡<\/span><span[^>]*>1<\/span>/)
})

test('a second person (@mom or @uwupentesting) makes it ♡ 2, never a double like', () => {
  const momLikes = toggleLikeSet(toggleLikeSet([], 'sukar3tto'), 'mom')
  const uwuLikes = toggleLikeSet(toggleLikeSet([], 'sukar3tto'), 'uwupentesting')
  assert.equal(momLikes.size, 2)
  assert.equal(uwuLikes.size, 2)
  assert.equal(toggleLikeSet(momLikes, 'mom').size, 1)
  assert.equal(toggleLikeSet(toggleLikeSet(momLikes, 'mom'), 'mom').size, 2)
  assert.equal(nextLikeCount(1, false, true), 2)

  const markup = render([artistMoment({ heartedByMe: true, likeCount: 2 })])
  assert.match(markup, /<span aria-hidden="true">♡<\/span><span[^>]*>2<\/span>/)
})

test('unliking from one account returns to ♡ 1 and survives reload', () => {
  const remaining = toggleLikeSet(new Set(['sukar3tto', 'mom']), 'mom')
  assert.deepEqual([...remaining], ['sukar3tto'])
  assert.deepEqual(optimisticLikeState(true, 2), { heartedByMe: false, likeCount: 1 })

  assert.match(serverSource, /INSERT INTO moment_likes[\s\S]*ON CONFLICT \(moment_id, username\) DO NOTHING/)
  assert.match(serverSource, /DELETE FROM moment_likes WHERE moment_id = \$1 AND username = \$2/)
  assert.match(serverSource, /SELECT moment_id, username FROM moment_likes/)

  const markup = render([artistMoment({ heartedByMe: false, likeCount: 1 })])
  assert.match(markup, /<span aria-hidden="true">♡<\/span><span[^>]*>1<\/span>/)
})

test('a regular photo Moment still has a heart with no number', () => {
  const markup = render([artistMoment({
    artist: undefined,
    likeCount: undefined,
    mediaKind: 'image',
    mediaDataUrl: 'data:image/png;base64,AAAA',
  })])
  assert.match(markup, /<span aria-hidden="true">♡<\/span><\/button>/)
  assert.doesNotMatch(markup, /<span[^>]*text-\[16px\][^>]*>\d+<\/span>/)
  assert.match(markup, /<img/)
})
