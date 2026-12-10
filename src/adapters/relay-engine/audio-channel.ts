// The /audio channel player: RAU1 frames arrive over a WebSocket
// and PCM frames are scheduled on an AudioContext through a gain
// node (the volume/mute control). Scheduling keeps a small cursor
// ahead of the context clock; when the cursor falls behind (a
// stalled tab, a network gap) it re-bases instead of piling up
// late buffers. Opus frames are reported as unsupported — the
// engine's audio source emits PCM today.
import {
  AUDIO_CODEC_PCM_S16LE,
  parseAudioFrame,
} from '../../core/protocol/audio.js';
import { TransportError } from '../../ports/errors.js';
import type { AudioEvents, AudioHandle } from '../../ports/host-transport.js';
import { wsBase } from '../screen-relay/http-client.js';

export function openAudioChannel(
  engineUrl: string,
  token: Promise<string>,
  events: AudioEvents,
): AudioHandle {
  let socket: WebSocket | null = null;
  let context: AudioContext | null = null;
  let gain: GainNode | null = null;
  let cursor = 0;
  let muted = true;
  let volume = 0.8;
  let closed = false;
  let failed = false;

  const fail = (error: TransportError) => {
    if (closed || failed) return;
    failed = true;
    events.onError(error);
  };

  const applyGain = () => {
    if (gain && context) gain.gain.setTargetAtTime(muted ? 0 : volume, context.currentTime, 0.02);
  };

  const ensureContext = (): AudioContext => {
    if (!context) {
      context = new AudioContext();
      gain = context.createGain();
      gain.gain.value = 0;
      gain.connect(context.destination);
      cursor = context.currentTime;
    }
    return context;
  };

  const playPcm = (payload: Uint8Array, channels: number, sampleRate: number) => {
    const ctx = ensureContext();
    const samples = payload.length / 2 / channels;
    if (samples <= 0) return;
    const buffer = ctx.createBuffer(channels, samples, sampleRate);
    const view = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
    for (let channel = 0; channel < channels; channel++) {
      const data = buffer.getChannelData(channel);
      for (let i = 0; i < samples; i++) {
        data[i] = view.getInt16((i * channels + channel) * 2, true) / 32768;
      }
    }
    const source = ctx.createBufferSource();
    source.buffer = buffer;
    source.connect(gain!);
    const startAt = Math.max(cursor, ctx.currentTime + 0.03);
    source.start(startAt);
    cursor = startAt + buffer.duration;
  };

  void token.then(
    (resolved) => {
      if (closed) return;
      socket = new WebSocket(wsBase(engineUrl) + '/audio', ['nsl1', `bearer.${resolved}`]);
      socket.binaryType = 'arraybuffer';
      socket.addEventListener('message', (event) => {
        if (!(event.data instanceof ArrayBuffer)) return;
        const frame = parseAudioFrame(new Uint8Array(event.data));
        if (!frame) return;
        if (frame.codec !== AUDIO_CODEC_PCM_S16LE) {
          fail(new TransportError('unsupported', 'The audio channel carries an unsupported codec'));
          return;
        }
        playPcm(frame.data, Math.max(1, frame.channels), frame.sampleRate);
      });
      socket.addEventListener('error', () =>
        fail(new TransportError('network', 'Audio channel failed')),
      );
      socket.addEventListener('close', () =>
        fail(new TransportError('network', 'Audio channel closed')),
      );
    },
    () => fail(new TransportError('unauthorized', 'No credential stored for this session')),
  );

  return {
    setMuted(next: boolean) {
      muted = next;
      if (!muted) {
        ensureContext();
        void context?.resume();
      }
      applyGain();
    },
    setVolume(next: number) {
      volume = Math.min(1, Math.max(0, next));
      applyGain();
    },
    close() {
      closed = true;
      socket?.close();
      void context?.close();
      socket = null;
      context = null;
      gain = null;
    },
  };
}
