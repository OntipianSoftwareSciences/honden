import { apiUrl, authHeaders } from '../api/client'

type Send = (event: any) => void

type Peer = { pc: RTCPeerConnection; stream: MediaStream }

export type HiveMediaSnapshot = {
  active: boolean
  muted: boolean
  localStream: MediaStream | null
  remoteStreams: Array<{ username: string; stream: MediaStream }>
  error: string
}

function idle(): HiveMediaSnapshot {
  return { active: false, muted: true, localStream: null, remoteStreams: [], error: '' }
}

async function getIceServers(): Promise<RTCIceServer[]> {
  try {
    const res = await fetch(apiUrl(`/api/turn-config?t=${Date.now()}`), { headers: authHeaders(), cache: 'no-store' })
    if (res.ok) {
      const data = await res.json() as any
      const urls = String(data.urls || '').split(/[\s,]+/).map((s: string) => s.trim()).filter(Boolean)
      if (urls.length && data.username && data.credential) {
        return [{ urls: ['stun:stun.l.google.com:19302'] }, { urls, username: data.username, credential: data.credential }]
      }
    }
  } catch {}
  return [{ urls: ['stun:stun.l.google.com:19302', 'stun:stun1.l.google.com:19302'] }]
}

export class HiveCallManager {
  private sendSignal: Send = () => {}
  private peers = new Map<string, Peer>()
  private local: MediaStream | null = null
  private groupId = ''
  private callId = ''
  private me = ''
  private members: string[] = []
  private wantMic = false
  private onChange: (s: HiveMediaSnapshot) => void = () => {}
  private snap: HiveMediaSnapshot = idle()

  setSender(send: Send) { this.sendSignal = send }
  subscribe(cb: (s: HiveMediaSnapshot) => void) { this.onChange = cb; cb(this.snap); return () => { if (this.onChange === cb) this.onChange = () => {} } }
  private emit(patch: Partial<HiveMediaSnapshot> = {}) { this.snap = { ...this.snap, ...patch, remoteStreams: [...this.peers.entries()].map(([username, p]) => ({ username, stream: p.stream })) }; this.onChange(this.snap) }

  async sync(opts: { groupId: string; callId: string; me: string; participants: string[]; wantMic: boolean }) {
    this.groupId = opts.groupId; this.callId = opts.callId; this.me = opts.me; this.wantMic = opts.wantMic
    this.members = opts.participants.filter((p) => p !== opts.me)
    if (!opts.wantMic) {
      await this.stopLocal()
    } else {
      await this.ensureLocal()
    }
    // prune peers
    for (const [name, peer] of this.peers) {
      if (!this.members.includes(name)) { peer.pc.close(); this.peers.delete(name) }
    }
    // connect to peers (deterministic initiator to avoid glare)
    for (const name of this.members) {
      await this.ensurePeer(name)
    }
    this.emit({ active: true, muted: !this.wantMic })
  }

  private async ensureLocal() {
    if (this.local) return this.local
    try {
      this.local = await navigator.mediaDevices.getUserMedia({ audio: true, video: false })
      this.emit({ localStream: this.local, error: '' })
      // add to existing peers
      for (const [name, peer] of this.peers) {
        for (const track of this.local.getTracks()) {
          const sender = peer.pc.getSenders().find((s) => s.track?.kind === track.kind)
          if (sender) await sender.replaceTrack(track)
          else peer.pc.addTrack(track, this.local!)
        }
        // renegotiate if we are initiator
        if (this.me < name) await this.makeOffer(name, peer.pc)
      }
    } catch (err: any) {
      this.emit({ error: err?.name === 'NotAllowedError' ? 'Microphone permission is off.' : 'Could not start microphone.' })
      this.wantMic = false
    }
    return this.local
  }

  private async stopLocal() {
    if (this.local) {
      for (const t of this.local.getTracks()) t.stop()
      this.local = null
    }
    // keep connections (can still listen) but remove senders tracks
    for (const [name, peer] of this.peers) {
      for (const sender of peer.pc.getSenders()) { try { if (sender.track) sender.track.stop() } catch {}; try { peer.pc.removeTrack(sender) } catch {} }
      if (this.me < name) { try { await this.makeOffer(name, peer.pc) } catch {} }
    }
    this.emit({ localStream: null, muted: true })
  }

  private async ensurePeer(name: string) {
    if (this.peers.has(name)) return this.peers.get(name)!
    const pc = new RTCPeerConnection({ iceServers: await getIceServers() })
    const stream = new MediaStream()
    const peer = { pc, stream }
    this.peers.set(name, peer)
    pc.ontrack = (e) => { if (!stream.getTracks().some((t) => t.id === e.track.id)) stream.addTrack(e.track); this.emit() }
    pc.onicecandidate = (e) => { if (e.candidate && this.groupId && this.callId) this.sendSignal({ type: 'hive:ice', groupId: this.groupId, callId: this.callId, to: name, candidate: e.candidate.toJSON ? e.candidate.toJSON() : e.candidate }) }
    pc.onconnectionstatechange = () => { if (pc.connectionState === 'failed' || pc.connectionState === 'closed') { /* keep; next sync/offer may recover */ } }
    if (this.local) for (const track of this.local.getTracks()) pc.addTrack(track, this.local)
    this.emit()
    if (this.me < name) await this.makeOffer(name, pc)
    return peer
  }

  private async makeOffer(name: string, pc: RTCPeerConnection) {
    try {
      const offer = await pc.createOffer()
      await pc.setLocalDescription(offer)
      this.sendSignal({ type: 'hive:offer', groupId: this.groupId, callId: this.callId, to: name, sdp: pc.localDescription ?? offer })
    } catch {}
  }

  async handleSignal(event: any) {
    const from = typeof event.from === 'string' ? event.from : ''
    if (!from || event.groupId !== this.groupId || event.callId !== this.callId) return
    const peer = await this.ensurePeer(from)
    try {
      if (event.type === 'hive:offer' && event.sdp) {
        await peer.pc.setRemoteDescription(event.sdp)
        if (this.local) for (const track of this.local.getTracks()) { if (!peer.pc.getSenders().some((s)=>s.track?.id===track.id)) peer.pc.addTrack(track, this.local) }
        const answer = await peer.pc.createAnswer()
        await peer.pc.setLocalDescription(answer)
        this.sendSignal({ type: 'hive:answer', groupId: this.groupId, callId: this.callId, to: from, sdp: peer.pc.localDescription ?? answer })
      } else if (event.type === 'hive:answer' && event.sdp) {
        await peer.pc.setRemoteDescription(event.sdp)
      } else if (event.type === 'hive:ice' && event.candidate) {
        try { await peer.pc.addIceCandidate(event.candidate) } catch {}
      } else if (event.type === 'hive:leave') {
        peer.pc.close(); this.peers.delete(from); this.emit()
      }
    } catch {}
  }

  async leave(notify = true) {
    if (notify && this.groupId && this.callId) {
      // best-effort notify others in room
      this.sendSignal({ type: 'hive:leave', groupId: this.groupId, callId: this.callId })
    }
    for (const peer of this.peers.values()) peer.pc.close()
    this.peers.clear()
    await this.stopLocal()
    this.groupId = ''; this.callId = ''; this.members = []; this.wantMic = false
    this.emit({ active: false, muted: true, error: '' })
  }
}

export const hiveCallManager = new HiveCallManager()
