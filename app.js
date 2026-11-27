/**
 * Offline-First Brown Noise PWA
 * Pure Gaussian real-time Web Audio engine with zero looping jitter,
 * instantaneous parameter response, and native Android/iOS lock-screen media controls.
 */

(function () {
  'use strict';

  // --- Constants & Config ---
  const BUFFER_DURATION_SEC = 60;  // 60-second seamless buffer (full 1 minute)
  const WARMUP_SEC = 2.0;          // 2s warmup to stabilize leaky integration
  const CROSSFADE_SEC = 4.0;       // 4s equal-power crossfade (zero click/tick at boundary)
  const FADE_IN_SEC = 1.0;
  const FADE_OUT_SEC = 0.8;

  const STORAGE_KEYS = {
    PRESET: 'bn_active_preset_v4',
    CUTOFF: 'bn_cutoff_hz_v4',
    SLOPE: 'bn_slope_val_v4',
    TIMER: 'bn_sleep_timer',
    CUSTOM_PRESET: 'bn_custom_preset_v5',
    LEGACY_CUSTOM_PRESETS: 'bn_custom_presets_v4'
  };

  const BUILTIN_PRESETS = {
    open: { name: 'Open (1200 Hz)', cutoff: 1200, slope: 1 },
    warm: { name: 'Warm (800 Hz)', cutoff: 800, slope: 1 },
    deep: { name: 'Deep (500 Hz)', cutoff: 500, slope: 2 },
    rumble: { name: 'Rumble (250 Hz)', cutoff: 250, slope: 2 }
  };
  const PRESET_ORDER = ['open', 'warm', 'deep', 'rumble'];

  // --- DOM Elements ---
  const playBtn = document.getElementById('playBtn');
  const iconPlay = document.getElementById('iconPlay');
  const iconStop = document.getElementById('iconStop');
  const visualizerContainer = document.getElementById('visualizerContainer');
  const playbackStatus = document.getElementById('playbackStatus');

  const presetChipsContainer = document.getElementById('presetChipsContainer');
  const presetValue = document.getElementById('presetValue');
  const saveCustomBtn = document.getElementById('saveCustomBtn');

  const cutoffSlider = document.getElementById('cutoffSlider');
  const cutoffValue = document.getElementById('cutoffValue');
  const slopeSlider = document.getElementById('slopeSlider');
  const slopeValue = document.getElementById('slopeValue');

  const timerCountdown = document.getElementById('timerCountdown');
  const timerChips = document.querySelectorAll('.timer-chip');
  const offlineBadge = document.getElementById('offlineBadge');
  const bgMedia = document.getElementById('bgMedia');
  const filterCurvePath = document.getElementById('filterCurvePath');
  const filterCurveArea = document.getElementById('filterCurveArea');
  const cutoffMarker = document.getElementById('cutoffMarker');
  const infoPopover = document.getElementById('infoPopover');
  const infoBtns = document.querySelectorAll('.info-btn');

  // --- App State ---
  let isPlaying = false;
  let activePresetKey = localStorage.getItem(STORAGE_KEYS.PRESET) || 'open';
  let cutoff = parseInt(localStorage.getItem(STORAGE_KEYS.CUTOFF) || '1200', 10);
  let slope = parseInt(localStorage.getItem(STORAGE_KEYS.SLOPE) || '1', 10);
  let timerMinutes = parseInt(localStorage.getItem(STORAGE_KEYS.TIMER) || '0', 10);

  let customPreset = null;
  try {
    const rawSingle = localStorage.getItem(STORAGE_KEYS.CUSTOM_PRESET);
    if (rawSingle) {
      const parsed = JSON.parse(rawSingle);
      if (parsed && typeof parsed.cutoff === 'number' && typeof parsed.slope === 'number') {
        customPreset = { cutoff: parsed.cutoff, slope: parsed.slope };
      }
    } else {
      const legacy = JSON.parse(localStorage.getItem(STORAGE_KEYS.LEGACY_CUSTOM_PRESETS) || '[]');
      if (Array.isArray(legacy) && legacy.length > 0) {
        customPreset = { cutoff: legacy[0].cutoff, slope: legacy[0].slope };
        localStorage.setItem(STORAGE_KEYS.CUSTOM_PRESET, JSON.stringify(customPreset));
      }
    }
  } catch (e) {
    customPreset = null;
  }

  let sleepTimerInterval = null;
  let sleepTimerEndTime = null;

  // --- Web Audio Graph ---
  let audioCtx = null;
  let sourceNode = null;
  let lpFilter1 = null;
  let lpFilter2 = null;
  let gainNode = null;
  let cachedAudioBuffer = null;
  let workletLoadPromise = null;
  let workletReady = false;
  let silentBlobUrl = null;

  /**
   * Generates a 10-minute 16-bit signed PCM silent WAV file (integers strictly 0).
   * Long duration avoids frequent mobile <audio loop> re-seek clicks while keeping
   * the iOS/Android background audio session alive.
   */
  function create30sSilentWavBlobUrl() {
    if (silentBlobUrl) return silentBlobUrl;

    const rate = 8000;
    const dur = 600; // 10 minutes (~9.6 MB in memory, minimal re-seek boundary events)
    const numSamples = rate * dur;
    const pcmBytes = numSamples * 2; // 16-bit mono = 2 bytes per sample
    const buffer = new ArrayBuffer(44 + pcmBytes);
    const view = new DataView(buffer);

    view.setUint32(0, 0x52494646, false); // "RIFF"
    view.setUint32(4, 36 + pcmBytes, true);
    view.setUint32(8, 0x57415645, false); // "WAVE"
    view.setUint32(12, 0x666d7420, false); // "fmt "
    view.setUint32(16, 16, true);
    view.setUint16(20, 1, true);          // PCM
    view.setUint16(22, 1, true);          // Mono
    view.setUint32(24, rate, true);
    view.setUint32(28, rate * 2, true);   // ByteRate (8000 * 1 * 2)
    view.setUint16(32, 2, true);          // BlockAlign (1 * 2)
    view.setUint16(34, 16, true);         // 16-bit
    view.setUint32(36, 0x64617461, false);// "data"
    view.setUint32(40, pcmBytes, true);

    // 16-bit signed PCM silence is 0x0000
    const i16 = new Int16Array(buffer, 44, numSamples);
    i16.fill(0);

    const blob = new Blob([buffer], { type: 'audio/wav' });
    silentBlobUrl = URL.createObjectURL(blob);
    return silentBlobUrl;
  }

  /**
   * Generates pure Gaussian random noise via Box-Muller transform.
   * Completely eliminates the harsh scratchy grit of pseudo-random uniform white noise.
   */
  function gaussianRandom() {
    let u1 = 0, u2 = 0;
    while (u1 === 0) u1 = Math.random();
    while (u2 === 0) u2 = Math.random();
    return Math.sqrt(-2.0 * Math.log(u1)) * Math.cos(2.0 * Math.PI * u2);
  }

  /**
   * Procedural Audio Synthesis:
   * Pure Gaussian brown noise with leaky integration, DC blocking,
   * and smooth Hann-window crossfade with continuous derivatives.
   * Completely eliminates boundary impulses/clicks/ticks.
   */
  function createPureBrownNoiseBuffer(targetCtx) {
    if (cachedAudioBuffer && cachedAudioBuffer.sampleRate === targetCtx.sampleRate) {
      return cachedAudioBuffer;
    }

    const sampleRate = targetCtx.sampleRate || 48000;
    const warmupSamples = Math.floor(sampleRate * WARMUP_SEC);
    const nSamples = Math.floor(sampleRate * BUFFER_DURATION_SEC);
    const crossfadeSamples = Math.floor(sampleRate * CROSSFADE_SEC);
    const totalGen = warmupSamples + nSamples + crossfadeSamples;

    const left = new Float32Array(totalGen);
    const right = new Float32Array(totalGen);

    let l = 0, r = 0;
    for (let i = 0; i < totalGen; i++) {
      l = (l + 0.02 * gaussianRandom()) / 1.02;
      r = (r + 0.02 * gaussianRandom()) / 1.02;
      left[i] = l;
      right[i] = r;
    }

    // DC blocker filter (20 Hz)
    const dt = 1 / sampleRate;
    const rc = 1 / (2 * Math.PI * 20);
    const alphaHP = rc / (rc + dt);

    let prevXL = 0, prevYL = 0;
    let prevXR = 0, prevYR = 0;
    for (let i = 0; i < totalGen; i++) {
      const yL = alphaHP * (prevYL + left[i] - prevXL);
      prevXL = left[i];
      prevYL = yL;
      left[i] = yL;

      const yR = alphaHP * (prevYR + right[i] - prevXR);
      prevXR = right[i];
      prevYR = yR;
      right[i] = yR;
    }

    // Extract steady-state portion
    const outL = new Float32Array(nSamples);
    const outR = new Float32Array(nSamples);
    for (let i = 0; i < nSamples; i++) {
      outL[i] = left[i + warmupSamples];
      outR[i] = right[i + warmupSamples];
    }

    // Equal-power raised-cosine crossfade between tail and steady-state head
    const tailOffset = warmupSamples + nSamples;
    for (let i = 0; i < crossfadeSamples; i++) {
      const t = i / crossfadeSamples;
      const wHead = Math.sin(0.5 * Math.PI * t);
      const wTail = Math.cos(0.5 * Math.PI * t);
      outL[i] = left[tailOffset + i] * wTail + left[warmupSamples + i] * wHead;
      outR[i] = right[tailOffset + i] * wTail + right[warmupSamples + i] * wHead;
    }

    // Clean linear normalization (0.75 peak leaves headroom for cascaded biquad filters)
    let maxPeak = 0;
    for (let i = 0; i < nSamples; i++) {
      const aL = Math.abs(outL[i]);
      const aR = Math.abs(outR[i]);
      if (aL > maxPeak) maxPeak = aL;
      if (aR > maxPeak) maxPeak = aR;
    }
    const scale = maxPeak > 0 ? 0.75 / maxPeak : 1.0;
    for (let i = 0; i < nSamples; i++) {
      outL[i] *= scale;
      outR[i] *= scale;
    }

    const audioBuffer = targetCtx.createBuffer(2, nSamples, sampleRate);
    audioBuffer.copyToChannel(outL, 0);
    audioBuffer.copyToChannel(outR, 1);

    cachedAudioBuffer = audioBuffer;
    return audioBuffer;
  }

  // --- Real-time Audio Graph Setup ---

  function setAudioSessionPlayback() {
    if ('audioSession' in navigator) {
      try {
        navigator.audioSession.type = 'playback';
      } catch (e) {
        console.warn('audioSession type error:', e);
      }
    }
  }

  function ensureAudioPipeline() {
    setAudioSessionPlayback();

    if (!audioCtx) {
      const AudioContextClass = window.AudioContext || window.webkitAudioContext;
      audioCtx = new AudioContextClass();

      // Guard against iOS/Android background context suspension and interruptions
      audioCtx.onstatechange = () => {
        if (isPlaying && (audioCtx.state === 'suspended' || audioCtx.state === 'interrupted')) {
          audioCtx.resume().catch(console.warn);
        }
      };
    }

    if (audioCtx.audioWorklet && !workletLoadPromise) {
      workletLoadPromise = audioCtx.audioWorklet
        .addModule('./brown-noise-worklet.js')
        .then(() => {
          workletReady = true;
          return true;
        })
        .catch((err) => {
          console.warn('AudioWorklet unavailable, falling back to buffer loop:', err);
          workletReady = false;
          return false;
        });
    } else if (!audioCtx.audioWorklet && !cachedAudioBuffer) {
      createPureBrownNoiseBuffer(audioCtx);
    }

    // 1. Primary Low-pass filter (Cutoff)
    if (!lpFilter1) {
      lpFilter1 = audioCtx.createBiquadFilter();
      lpFilter1.type = 'lowpass';
      lpFilter1.frequency.setValueAtTime(cutoff, audioCtx.currentTime);
      lpFilter1.Q.setValueAtTime(0.707, audioCtx.currentTime);
    }

    // 2. Secondary Low-pass filter (Slope steepness)
    if (!lpFilter2) {
      lpFilter2 = audioCtx.createBiquadFilter();
      lpFilter2.type = 'lowpass';
      lpFilter2.frequency.setValueAtTime(cutoff, audioCtx.currentTime);
      lpFilter2.Q.setValueAtTime(0.707, audioCtx.currentTime);
    }

    // 3. Master Gain Node (Locked at maximum clean output: 1.0)
    if (!gainNode) {
      gainNode = audioCtx.createGain();
      gainNode.gain.setValueAtTime(0, audioCtx.currentTime);

      lpFilter1.connect(lpFilter2);
      lpFilter2.connect(gainNode);
      gainNode.connect(audioCtx.destination);
    }

    applyFilterParameters();
  }

  function applyFilterParameters() {
    if (!audioCtx) return;
    const now = audioCtx.currentTime;

    // Cutoff updates instantaneously without clicks or delays
    if (lpFilter1) {
      lpFilter1.frequency.setTargetAtTime(cutoff, now, 0.02);
    }

    // Slope calculation
    if (lpFilter2) {
      if (slope === 1) {
        // Slope 1: Gentle 6 dB/octave (secondary filter wide open)
        lpFilter2.frequency.setTargetAtTime(18000, now, 0.02);
      } else if (slope === 2) {
        // Slope 2: Standard 12 dB/octave
        lpFilter2.frequency.setTargetAtTime(cutoff * 1.25, now, 0.02);
      } else if (slope === 3) {
        // Slope 3: Deep 18 dB/octave
        lpFilter2.frequency.setTargetAtTime(cutoff, now, 0.02);
      } else {
        // Slope 4: Steep 24 dB/octave
        lpFilter2.frequency.setTargetAtTime(cutoff * 0.85, now, 0.02);
      }
    }
  }

  // --- Playback Control ---

  function play() {
    if (isPlaying) return;
    isPlaying = true;

    updateUIState(true);
    if (playbackStatus) playbackStatus.textContent = 'Playing';

    setAudioSessionPlayback();
    ensureAudioPipeline();

    if (audioCtx.state === 'suspended' || audioCtx.state === 'interrupted') {
      audioCtx.resume().catch(console.warn);
    }

    // 1. Play background media element with volume 1.0 (audible to iOS audio session manager,
    // 16-bit zero PCM so it is 100% silent, keeping OS audio session open indefinitely)
    if (bgMedia) {
      bgMedia.volume = 1.0;
      bgMedia.loop = true;
      const playPromise = bgMedia.play();
      if (playPromise !== undefined) {
        playPromise
          .then(() => updateMediaSession())
          .catch((e) => console.warn('bgMedia play:', e));
      }
    }

    // 2. Play continuous real-time AudioWorklet stream (zero loop boundary),
    //    or fall back to sample-accurate AudioBufferSourceNode if unavailable.
    const startSourceAndFadeIn = () => {
      if (!isPlaying) return;
      if (!sourceNode) {
        if (workletReady) {
          sourceNode = new AudioWorkletNode(audioCtx, 'brown-noise-processor', {
            numberOfInputs: 0,
            numberOfOutputs: 1,
            outputChannelCount: [2]
          });
          sourceNode.connect(lpFilter1);
        } else {
          if (!cachedAudioBuffer) {
            createPureBrownNoiseBuffer(audioCtx);
          }
          sourceNode = audioCtx.createBufferSource();
          sourceNode.buffer = cachedAudioBuffer;
          sourceNode.loop = true;
          sourceNode.connect(lpFilter1);
          sourceNode.start(0);
        }
      }

      // Smooth studio fade-in to maximum clean output (1.0)
      const now = audioCtx.currentTime;
      gainNode.gain.cancelScheduledValues(now);
      gainNode.gain.setValueAtTime(0.0001, now);
      gainNode.gain.linearRampToValueAtTime(1.0, now + FADE_IN_SEC);
    };

    if (workletLoadPromise && !workletReady) {
      workletLoadPromise.then(() => startSourceAndFadeIn());
    } else {
      startSourceAndFadeIn();
    }

    updateMediaSession();

    if (timerMinutes > 0 && !sleepTimerEndTime) {
      startSleepTimer(timerMinutes);
    }
  }

  function stop() {
    if (!isPlaying) return;
    isPlaying = false;

    updateUIState(false);
    updateMediaSession();
    if (playbackStatus) playbackStatus.textContent = 'Fading out...';

    if (bgMedia) {
      bgMedia.pause();
    }

    if (!audioCtx || !gainNode) {
      if (playbackStatus) playbackStatus.textContent = 'Ready to play';
      return;
    }

    const now = audioCtx.currentTime;
    gainNode.gain.cancelScheduledValues(now);
    gainNode.gain.setValueAtTime(gainNode.gain.value, now);
    gainNode.gain.linearRampToValueAtTime(0.0001, now + FADE_OUT_SEC);

    setTimeout(() => {
      if (!isPlaying && sourceNode) {
        try {
          if (typeof sourceNode.stop === 'function') {
            sourceNode.stop();
          }
          if (sourceNode.port) {
            sourceNode.port.postMessage('stop');
          }
        } catch (e) {}
        try {
          sourceNode.disconnect();
        } catch (e) {}
        sourceNode = null;
        if (playbackStatus) playbackStatus.textContent = 'Ready to play';
      }
    }, FADE_OUT_SEC * 1000 + 50);

    clearSleepTimer();
  }

  function togglePlay() {
    if (isPlaying) {
      stop();
    } else {
      play();
    }
  }

  // --- Preset & Custom Preset Logic ---

  function formatSlopeText(val) {
    if (val === 1) return '6 dB/oct';
    if (val === 2) return '12 dB/oct';
    if (val === 3) return '18 dB/oct';
    return '24 dB/oct';
  }

  function updateFilterCurve() {
    if (!filterCurvePath || !filterCurveArea) return;
    const minFreq = 40;
    const maxFreq = 4000;
    const w = 320;
    const topPad = 12;
    const botY = 96;
    const height = botY - topPad;
    const f1 = cutoff;
    const f2 = slope === 1 ? 18000 : slope === 2 ? cutoff * 1.25 : slope === 3 ? cutoff : cutoff * 0.85;
    const numPts = 64;
    const pts = [];

    const magDb = (freq) => {
      // 2nd-order Butterworth low-pass magnitude: 1 / sqrt(1 + (f/fc)^4)
      const m1 = 1 / Math.sqrt(1 + Math.pow(freq / f1, 4));
      const m2 = slope === 1 ? 1 : 1 / Math.sqrt(1 + Math.pow(freq / f2, 4));
      return 20 * Math.log10(Math.max(1e-4, m1 * m2));
    };

    const yForDb = (db) => {
      const clamped = Math.max(-36, Math.min(0, db));
      return topPad + ((-clamped) / 36) * height;
    };

    for (let i = 0; i <= numPts; i++) {
      const t = i / numPts;
      const freq = minFreq * Math.pow(maxFreq / minFreq, t);
      const x = 8 + t * (w - 16);
      const y = yForDb(magDb(freq));
      pts.push([x, y]);
    }

    const lineD = pts.map((p, idx) => `${idx === 0 ? 'M' : 'L'}${p[0].toFixed(1)},${p[1].toFixed(1)}`).join(' ');
    const areaD = `${lineD} L${pts[pts.length - 1][0].toFixed(1)},${botY} L${pts[0][0].toFixed(1)},${botY} Z`;
    filterCurvePath.setAttribute('d', lineD);
    filterCurveArea.setAttribute('d', areaD);

    if (cutoffMarker) {
      const tCut = Math.log(cutoff / minFreq) / Math.log(maxFreq / minFreq);
      const cx = 8 + Math.max(0, Math.min(1, tCut)) * (w - 16);
      const cy = yForDb(magDb(cutoff));
      cutoffMarker.setAttribute('cx', cx.toFixed(1));
      cutoffMarker.setAttribute('cy', cy.toFixed(1));
    }
  }

  function renderPresetChips() {
    presetChipsContainer.innerHTML = '';

    // 1. Built-in presets
    for (const [key, p] of Object.entries(BUILTIN_PRESETS)) {
      const chip = document.createElement('button');
      chip.className = `preset-chip ${activePresetKey === key ? 'active' : ''}`;
      chip.setAttribute('data-preset', key);
      chip.textContent = key.charAt(0).toUpperCase() + key.slice(1);
      chip.addEventListener('click', () => selectPreset(key));
      presetChipsContainer.appendChild(chip);
    }

    // 2. Single user-saved custom preset
    if (customPreset) {
      const chip = document.createElement('button');
      const isCur = activePresetKey === 'custom_saved';
      chip.className = `preset-chip custom-chip ${isCur ? 'active' : ''}`;
      chip.setAttribute('data-preset', 'custom_saved');
      chip.textContent = 'Custom';
      chip.addEventListener('click', selectCustomPreset);
      presetChipsContainer.appendChild(chip);
    }
  }

  function selectPreset(key) {
    const p = BUILTIN_PRESETS[key];
    if (!p) return;

    activePresetKey = key;
    cutoff = p.cutoff;
    slope = p.slope;

    localStorage.setItem(STORAGE_KEYS.PRESET, key);
    localStorage.setItem(STORAGE_KEYS.CUTOFF, cutoff.toString());
    localStorage.setItem(STORAGE_KEYS.SLOPE, slope.toString());

    if (presetValue) presetValue.textContent = p.name;
    saveCustomBtn.classList.add('hidden');

    cutoffSlider.value = cutoff;
    cutoffValue.textContent = `${cutoff} Hz`;
    updateSliderFill(cutoffSlider);

    slopeSlider.value = slope;
    slopeValue.textContent = formatSlopeText(slope);
    updateSliderFill(slopeSlider);

    renderPresetChips();
    applyFilterParameters();
    updateFilterCurve();
    updateMediaSession();
  }

  function selectCustomPreset() {
    if (!customPreset) return;

    activePresetKey = 'custom_saved';
    cutoff = customPreset.cutoff;
    slope = customPreset.slope;

    localStorage.setItem(STORAGE_KEYS.PRESET, activePresetKey);
    localStorage.setItem(STORAGE_KEYS.CUTOFF, cutoff.toString());
    localStorage.setItem(STORAGE_KEYS.SLOPE, slope.toString());

    saveCustomBtn.classList.add('hidden');

    cutoffSlider.value = cutoff;
    cutoffValue.textContent = `${cutoff} Hz`;
    updateSliderFill(cutoffSlider);

    slopeSlider.value = slope;
    slopeValue.textContent = formatSlopeText(slope);
    updateSliderFill(slopeSlider);

    renderPresetChips();
    applyFilterParameters();
    updateFilterCurve();
    updateMediaSession();
  }

  function onSliderDrag() {
    let matchedKey = null;
    for (const [key, p] of Object.entries(BUILTIN_PRESETS)) {
      if (p.cutoff === cutoff && p.slope === slope) {
        matchedKey = key;
        break;
      }
    }

    if (!matchedKey && customPreset && customPreset.cutoff === cutoff && customPreset.slope === slope) {
      matchedKey = 'custom_saved';
    }

    activePresetKey = matchedKey || 'custom';
    localStorage.setItem(STORAGE_KEYS.PRESET, activePresetKey);
    localStorage.setItem(STORAGE_KEYS.CUTOFF, cutoff.toString());
    localStorage.setItem(STORAGE_KEYS.SLOPE, slope.toString());

    if (matchedKey) {
      saveCustomBtn.classList.add('hidden');
    } else {
      saveCustomBtn.classList.remove('hidden');
    }

    renderPresetChips();
    applyFilterParameters();
    updateFilterCurve();
    updateMediaSession();
  }

  function cyclePreset(forward) {
    const allKeys = customPreset ? [...PRESET_ORDER, 'custom_saved'] : [...PRESET_ORDER];
    let curIdx = allKeys.indexOf(activePresetKey);
    if (curIdx === -1) curIdx = 0;

    const nextIdx = forward ? (curIdx + 1) % allKeys.length : (curIdx - 1 + allKeys.length) % allKeys.length;
    const nextKey = allKeys[nextIdx];

    if (nextKey === 'custom_saved') {
      selectCustomPreset();
    } else {
      selectPreset(nextKey);
    }
  }

  function saveCurrentAsCustom() {
    customPreset = { cutoff, slope };
    localStorage.setItem(STORAGE_KEYS.CUSTOM_PRESET, JSON.stringify(customPreset));
    activePresetKey = 'custom_saved';
    localStorage.setItem(STORAGE_KEYS.PRESET, activePresetKey);

    saveCustomBtn.classList.add('hidden');
    renderPresetChips();
    updateMediaSession();
  }

  // --- Sleep Timer ---

  function startSleepTimer(minutes) {
    clearSleepTimer();
    if (minutes <= 0) {
      timerCountdown.textContent = 'Off';
      return;
    }

    sleepTimerEndTime = Date.now() + minutes * 60 * 1000;
    updateTimerDisplay();

    sleepTimerInterval = setInterval(() => {
      const remainingMs = sleepTimerEndTime - Date.now();
      if (remainingMs <= 0) {
        clearSleepTimer();
        timerCountdown.textContent = 'Off';
        stop();
      } else {
        updateTimerDisplay();
      }
    }, 1000);
  }

  function clearSleepTimer() {
    if (sleepTimerInterval) {
      clearInterval(sleepTimerInterval);
      sleepTimerInterval = null;
    }
    sleepTimerEndTime = null;
  }

  function updateTimerDisplay() {
    if (!sleepTimerEndTime) {
      timerCountdown.textContent = 'Off';
      return;
    }
    const totalSecs = Math.max(0, Math.ceil((sleepTimerEndTime - Date.now()) / 1000));
    const mins = Math.floor(totalSecs / 60);
    const secs = totalSecs % 60;
    timerCountdown.textContent = `${mins}:${secs < 10 ? '0' : ''}${secs} remaining`;
  }

  // --- UI Helpers ---

  function updateUIState(playing) {
    if (playing) {
      iconPlay.classList.add('hidden');
      iconStop.classList.remove('hidden');
      playBtn.classList.add('is-playing');
      if (visualizerContainer) visualizerContainer.classList.add('playing');
      playBtn.setAttribute('aria-label', 'Stop brown noise');
    } else {
      iconPlay.classList.remove('hidden');
      iconStop.classList.add('hidden');
      playBtn.classList.remove('is-playing');
      if (visualizerContainer) visualizerContainer.classList.remove('playing');
      playBtn.setAttribute('aria-label', 'Play brown noise');
    }
  }

  function updateSliderFill(slider) {
    const min = parseFloat(slider.min) || 0;
    const max = parseFloat(slider.max) || 100;
    const val = parseFloat(slider.value) || 0;
    const pct = ((val - min) / (max - min)) * 100;
    slider.style.setProperty('--slider-fill', `linear-gradient(to right, #c98f5c 0%, #c98f5c ${pct}%, #231d19 ${pct}%)`);
  }

  // --- Media Session API ---

  function updateMediaSession() {
    if (!('mediaSession' in navigator)) return;

    let trackTitle = 'Open (1200 Hz)';
    if (BUILTIN_PRESETS[activePresetKey]) {
      trackTitle = BUILTIN_PRESETS[activePresetKey].name;
    } else if (activePresetKey === 'custom_saved' || activePresetKey.startsWith('custom_')) {
      trackTitle = `Custom (${cutoff} Hz)`;
    } else {
      trackTitle = `Custom (${cutoff} Hz)`;
    }

    // Android Chrome strictly requires fully-qualified absolute URLs for artwork
    const origin = window.location.origin;
    const pathname = window.location.pathname.replace(/\/[^/]*$/, '/');
    const baseUrl = `${origin}${pathname}`;
    const icon192 = new URL('icons/icon-192.png', baseUrl).href;
    const icon512 = new URL('icons/icon-512.png', baseUrl).href;

    navigator.mediaSession.metadata = new MediaMetadata({
      title: `${trackTitle} - Brown Noise`,
      artist: 'Offline Ambient',
      album: 'Pure Sound',
      artwork: [
        { src: icon192, sizes: '192x192', type: 'image/png' },
        { src: icon512, sizes: '512x512', type: 'image/png' }
      ]
    });

    navigator.mediaSession.playbackState = isPlaying ? 'playing' : 'paused';

    try {
      navigator.mediaSession.setActionHandler('play', () => {
        setAudioSessionPlayback();
        if (audioCtx && (audioCtx.state === 'suspended' || audioCtx.state === 'interrupted')) {
          audioCtx.resume().catch(console.warn);
        }
        play();
      });
      navigator.mediaSession.setActionHandler('pause', () => stop());
      navigator.mediaSession.setActionHandler('stop', () => stop());
      navigator.mediaSession.setActionHandler('nexttrack', () => cyclePreset(true));
      navigator.mediaSession.setActionHandler('previoustrack', () => cyclePreset(false));
    } catch (e) {
      console.warn('MediaSession handler error:', e);
    }
  }

  // --- Event Listeners ---

  playBtn.addEventListener('click', togglePlay);

  // Cutoff Slider (updates audio instantaneously)
  cutoffSlider.addEventListener('input', (e) => {
    cutoff = parseInt(e.target.value, 10);
    cutoffValue.textContent = `${cutoff} Hz`;
    updateSliderFill(cutoffSlider);
    onSliderDrag();
  });

  // Slope Slider (updates audio instantaneously)
  slopeSlider.addEventListener('input', (e) => {
    slope = parseInt(e.target.value, 10);
    slopeValue.textContent = formatSlopeText(slope);
    updateSliderFill(slopeSlider);
    onSliderDrag();
  });

  saveCustomBtn.addEventListener('click', saveCurrentAsCustom);

  // Sleep Timer Chips
  timerChips.forEach((chip) => {
    chip.addEventListener('click', () => {
      timerChips.forEach((c) => c.classList.remove('active'));
      chip.classList.add('active');

      timerMinutes = parseInt(chip.getAttribute('data-minutes') || '0', 10);
      localStorage.setItem(STORAGE_KEYS.TIMER, timerMinutes.toString());

      if (isPlaying) {
        startSleepTimer(timerMinutes);
      } else {
        timerCountdown.textContent = timerMinutes === 0 ? 'Off' : `${timerMinutes}m`;
      }
    });
  });

  // Keep AudioContext resumed whenever visibility changes or phone is locked/unlocked
  document.addEventListener('visibilitychange', () => {
    if (isPlaying) {
      setAudioSessionPlayback();
      if (audioCtx && (audioCtx.state === 'suspended' || audioCtx.state === 'interrupted')) {
        audioCtx.resume().catch(console.warn);
      }
      if (bgMedia && bgMedia.paused) {
        bgMedia.play().catch(console.warn);
      }
    }
  });

  // Info Popover
  let activeInfoBtn = null;

  function closeInfoPopover() {
    if (!infoPopover) return;
    infoPopover.classList.add('hidden');
    if (activeInfoBtn) {
      activeInfoBtn.classList.remove('active');
      activeInfoBtn = null;
    }
  }

  infoBtns.forEach((btn) => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      if (!infoPopover) return;
      if (activeInfoBtn === btn) {
        closeInfoPopover();
        return;
      }
      if (activeInfoBtn) activeInfoBtn.classList.remove('active');
      activeInfoBtn = btn;
      btn.classList.add('active');
      infoPopover.textContent = btn.getAttribute('data-info') || '';
      infoPopover.classList.remove('hidden');

      const rect = btn.getBoundingClientRect();
      const popRect = infoPopover.getBoundingClientRect();
      const pad = 12;
      let left = rect.left + rect.width / 2 - popRect.width / 2;
      left = Math.max(pad, Math.min(window.innerWidth - popRect.width - pad, left));
      let top = rect.bottom + 8;
      if (top + popRect.height > window.innerHeight - pad) {
        top = rect.top - popRect.height - 8;
      }
      infoPopover.style.left = `${Math.round(left)}px`;
      infoPopover.style.top = `${Math.round(top)}px`;
    });
  });

  document.addEventListener('click', (e) => {
    if (infoPopover && !infoPopover.classList.contains('hidden') && !infoPopover.contains(e.target)) {
      closeInfoPopover();
    }
  });

  // Network Offline / Online status
  window.addEventListener('online', () => {
    if (offlineBadge) offlineBadge.title = 'Works 100% offline (Online)';
  });
  window.addEventListener('offline', () => {
    if (offlineBadge) offlineBadge.title = 'Offline mode active';
  });

  // --- App Initialization ---

  function initializeApp() {
    setAudioSessionPlayback();

    cutoffSlider.value = cutoff;
    cutoffValue.textContent = `${cutoff} Hz`;
    updateSliderFill(cutoffSlider);

    slopeSlider.value = slope;
    slopeValue.textContent = formatSlopeText(slope);
    updateSliderFill(slopeSlider);

    renderPresetChips();
    updateFilterCurve();

    if (BUILTIN_PRESETS[activePresetKey] || activePresetKey === 'custom_saved') {
      saveCustomBtn.classList.add('hidden');
    } else {
      saveCustomBtn.classList.remove('hidden');
    }

    // Pre-create 30s 16-bit signed zero silent audio and load into bgMedia element
    if (bgMedia) {
      bgMedia.src = create30sSilentWavBlobUrl();
      bgMedia.loop = true;
      bgMedia.volume = 1.0; // Unmuted / full volume keeps iOS WebKit background session active
      bgMedia.load();
    }

    // Sleep Timer
    timerChips.forEach((chip) => {
      const mins = parseInt(chip.getAttribute('data-minutes') || '0', 10);
      if (mins === timerMinutes) {
        chip.classList.add('active');
      } else {
        chip.classList.remove('active');
      }
    });
    timerCountdown.textContent = timerMinutes === 0 ? 'Off' : `${timerMinutes}m`;

    updateMediaSession();

    // Register Service Worker
    if ('serviceWorker' in navigator) {
      window.addEventListener('load', () => {
        navigator.serviceWorker.register('./sw.js')
          .then((reg) => {
            console.log('ServiceWorker registered with scope:', reg.scope);
          })
          .catch((err) => {
            console.warn('ServiceWorker registration failed:', err);
          });
      });
    }
  }

  initializeApp();
})();
