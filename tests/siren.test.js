const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

/**
 * Loads public/audio.js inside a sandbox that emulates the minimal Web Audio
 * environment needed by EmergencySiren, then returns the exposed class.
 */
function loadEmergencySiren() {
  const code = fs.readFileSync(path.join(__dirname, '..', 'public', 'audio.js'), 'utf8');
  const sandbox = {
    window: {
      AudioContext: class MockAudioContext {
        constructor() {
          this.state = 'running';
          this.currentTime = 0;
          this.destination = {};
        }
        resume() {
          this.state = 'running';
          return Promise.resolve();
        }
        createOscillator() {
          return {
            type: 'sine',
            frequency: { setValueAtTime() {} },
            connect() {},
            start() {},
            stop() {}
          };
        }
        createGain() {
          return {
            gain: {
              setValueAtTime() {},
              exponentialRampToValueAtTime() {}
            },
            connect() {}
          };
        }
      }
    },
    navigator: { vibrate() {} },
    setInterval,
    clearInterval
  };
  vm.createContext(sandbox);
  vm.runInContext(code, sandbox);
  return sandbox.window.EmergencySiren;
}

test('Siren lifecycle: stop() halts the alarm loop at the end of an alert and allows a clean restart', () => {
  const EmergencySiren = loadEmergencySiren();
  assert.equal(typeof EmergencySiren, 'function');

  const siren = new EmergencySiren();
  assert.equal(siren.isPlaying, false);
  assert.equal(siren.timer, null);

  assert.equal(siren.arm(), true);
  assert.equal(siren.armed, true);

  // Alert becomes active -> siren starts looping.
  siren.start();
  assert.equal(siren.isPlaying, true);
  assert.ok(siren.timer);

  // End of alert (resolved / found safe / cancelled / expired) -> stop must
  // terminate the loop so no further bursts can be scheduled.
  siren.stop();
  assert.equal(siren.isPlaying, false);
  assert.equal(siren.timer, null);

  // The user's audio preference stays armed for the next alert.
  assert.equal(siren.armed, true);

  // A later alert can start the siren again after a previous one ended.
  siren.start();
  assert.equal(siren.isPlaying, true);
  assert.ok(siren.timer);
  siren.stop();
  assert.equal(siren.isPlaying, false);
  assert.equal(siren.timer, null);
});

test('Siren lifecycle: repeated stop() calls are safe and never resurrect the loop', () => {
  const EmergencySiren = loadEmergencySiren();
  const siren = new EmergencySiren();
  siren.arm();
  siren.start();
  siren.stop();
  siren.stop();
  assert.equal(siren.isPlaying, false);
  assert.equal(siren.timer, null);
});
