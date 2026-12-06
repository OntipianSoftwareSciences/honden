import assert from 'node:assert/strict'
import test from 'node:test'
import { makeNav, readNav, writeNav } from '../src/hooks/useScreenHistory'

function fakeHistory(initial: unknown = null) {
  const stack: unknown[] = [initial]
  let index = 0
  return {
    get state() {
      return stack[index]
    },
    pushState(state: unknown) {
      stack.splice(index + 1)
      stack.push(state)
      index += 1
    },
    replaceState(state: unknown) {
      stack[index] = state
    },
    back() {
      if (index > 0) index -= 1
    },
    forward() {
      if (index < stack.length - 1) index += 1
    },
  }
}

test('screen changes create real history entries that pop back without reloading', () => {
  const history = fakeHistory()
  writeNav(history, makeNav('chats', 0, 1), 'replace')
  writeNav(history, makeNav('chat', 1, 1), 'push')
  writeNav(history, makeNav('moments', 2, 1), 'push')

  assert.equal(readNav(history)?.screen, 'moments')
  history.back()
  assert.equal(readNav(history)?.screen, 'chat')
  history.back()
  assert.equal(readNav(history)?.screen, 'chats')
})

test('the Artist share form is its own entry inside Honey Moments', () => {
  const history = fakeHistory()
  writeNav(history, makeNav('moments', 1, 1), 'replace')
  writeNav(history, makeNav('moments', 2, 1, true), 'push')

  assert.equal(readNav(history)?.momentForm, true)
  history.back()
  assert.equal(readNav(history)?.screen, 'moments')
  assert.equal(readNav(history)?.momentForm, false)
})
