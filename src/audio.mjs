import { spawn } from 'node:child_process';

export const IN_RATE = 16000;
export const OUT_RATE = 24000;
const ECHO_TAIL_MS = 650;

/**
 * Native PipeWire microphone capture (16 kHz mono s16le raw PCM) and speaker playback (24 kHz mono s16le raw PCM).
 * Includes an automatic echo gate: tracks buffered playback duration + 650ms room tail so the mic never feeds
 * Marchmellow's own speaker output back into Gemini Live.
 */
export function createPipeWireAudio({ onMicChunk, onError, echoTailMs = ECHO_TAIL_MS, now = () => Date.now() } = {}) {
  let rec = null;
  let play = null;
  let playRate = OUT_RATE;
  let muted = false;
  let running = false;
  let playbackUntilMs = 0;

  const isEchoGated = () => now() < playbackUntilMs;

  function ensurePlayer(rate = OUT_RATE) {
    if (play && !play.killed && playRate === rate && play.stdin && !play.stdin.destroyed && play.stdin.writable) {
      return play;
    }
    if (play) {
      try { play.kill('SIGKILL'); } catch {}
      play = null;
    }
    playRate = rate;
    play = spawn('pw-play', ['--raw', `--rate=${rate}`, '--channels=1', '--format=s16', '-'], {
      stdio: ['pipe', 'ignore', 'pipe'],
    });
    play.stdin?.on('error', () => {});
    play.stderr?.on('data', () => {});
    play.on('error', (err) => onError?.(`pw-play error: ${err.message}`));
    play.on('exit', () => {
      play = null;
    });
    return play;
  }

  return {
    get running() {
      return running;
    },
    get muted() {
      return muted;
    },
    get echoGated() {
      return isEchoGated();
    },

    setMuted(v) {
      muted = Boolean(v);
    },

    startMic() {
      if (running) return;
      running = true;
      rec = spawn('pw-record', ['--raw', `--rate=${IN_RATE}`, '--channels=1', '--format=s16', '-'], {
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      rec.stdout.on('data', (chunk) => {
        if (!muted && running && chunk.length && !isEchoGated()) {
          onMicChunk?.(chunk);
        }
      });
      rec.stderr.on('data', () => {});
      rec.on('error', (err) => {
        running = false;
        onError?.(`pw-record error: ${err.message}`);
      });
      rec.on('exit', () => {
        running = false;
        rec = null;
      });
    },

    playPcm(base64OrBuf, rate = OUT_RATE) {
      const buf = typeof base64OrBuf === 'string' ? Buffer.from(base64OrBuf, 'base64') : Buffer.from(base64OrBuf);
      if (!buf.length) return;
      // 16-bit mono = 2 bytes per sample. Advance the echo-gate window by exact audio duration + room tail.
      const durationMs = Math.ceil((buf.length / (rate * 2)) * 1000);
      const t = now();
      const audioEnd = Math.max(t, playbackUntilMs - echoTailMs) + durationMs;
      playbackUntilMs = audioEnd + echoTailMs;

      const p = ensurePlayer(rate);
      if (p?.stdin && !p.stdin.destroyed && p.stdin.writable) {
        try {
          p.stdin.write(buf);
        } catch {}
      }
    },

    /** Immediately stop playback on user barge-in or stop. */
    flushPlayback() {
      playbackUntilMs = 0;
      if (!play) return;
      const p = play;
      play = null;
      try {
        p.stdin?.end();
        p.kill('SIGKILL');
      } catch {}
    },

    stop() {
      running = false;
      playbackUntilMs = 0;
      if (rec) {
        const r = rec;
        rec = null;
        try {
          r.kill('SIGTERM');
        } catch {}
      }
      this.flushPlayback();
    },
  };
}
