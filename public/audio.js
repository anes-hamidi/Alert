/**
 * Synthesizes an authentic WEA / CMAS dual-tone Emergency Attention Signal
 * (853 Hz + 960 Hz) using Web Audio API without requiring external audio files.
 */
class EmergencySiren {
  constructor() {
    this.ctx = null;
    this.isPlaying = false;
    this.timer = null;
    this.armed = false;
  }

  arm() {
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    if (!AudioCtx) return false;
    if (!this.ctx) {
      this.ctx = new AudioCtx();
    }
    if (this.ctx.state === 'suspended') {
      this.ctx.resume();
    }
    this.armed = true;
    return true;
  }

  playBurst(durationMs = 550) {
    if (!this.ctx) return;
    if (this.ctx.state === 'suspended') {
      this.ctx.resume();
    }
    const now = this.ctx.currentTime;
    const osc1 = this.ctx.createOscillator();
    const osc2 = this.ctx.createOscillator();
    const gain = this.ctx.createGain();

    osc1.type = 'sine';
    osc2.type = 'sine';
    osc1.frequency.setValueAtTime(853, now);
    osc2.frequency.setValueAtTime(960, now);

    gain.gain.setValueAtTime(0.001, now);
    gain.gain.exponentialRampToValueAtTime(0.16, now + 0.03);
    gain.gain.setValueAtTime(0.16, now + durationMs / 1000 - 0.04);
    gain.gain.exponentialRampToValueAtTime(0.001, now + durationMs / 1000);

    osc1.connect(gain);
    osc2.connect(gain);
    gain.connect(this.ctx.destination);

    osc1.start(now);
    osc2.start(now);
    osc1.stop(now + durationMs / 1000);
    osc2.stop(now + durationMs / 1000);
  }

  start() {
    if (this.isPlaying) return;
    this.arm();
    this.isPlaying = true;
    let step = 0;

    const triggerCycle = () => {
      if (!this.isPlaying) return;
      this.playBurst(step % 3 === 0 ? 750 : 420);
      if (navigator.vibrate && (!navigator.userActivation || navigator.userActivation.hasBeenActive)) {
        navigator.vibrate([400, 150, 400]);
      }
      step += 1;
    };

    triggerCycle();
    this.timer = setInterval(triggerCycle, 1100);
  }

  stop() {
    this.isPlaying = false;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    if (navigator.vibrate && (!navigator.userActivation || navigator.userActivation.hasBeenActive)) {
      navigator.vibrate(0);
    }
  }
}

window.EmergencySiren = EmergencySiren;
