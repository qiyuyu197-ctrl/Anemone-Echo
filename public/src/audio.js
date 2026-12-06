/**
 * Small local audio bus:
 *  - one song element + one voice element
 *  - WebAudio analysers for real mouth movement
 *  - no crossfade / DSP, original MementoMori files untouched
 */
export class AudioBus {
  constructor({ onTime = () => {}, onEnded = () => {}, onError = () => {}, onState = () => {} } = {}) {
    this.onTime = onTime;
    this.onEnded = onEnded;
    this.onError = onError;
    this.onState = onState;
    this.context = null;
    this.song = new Audio();
    this.song.preload = 'metadata';
    this.voice = new Audio();
    this.voice.preload = 'auto';
    this.songSource = null;
    this.voiceSource = null;
    this.songAnalyser = null;
    this.voiceAnalyser = null;
    this.songGain = null;
    this.voiceGain = null;
    this.fadeGain = null;
    this.volume = 0.78;
    this.fadeEnabled = true;
    this.fadeMs = 180;
    this.fadeLevel = 1;
    this.fadeToken = 0;
    this.playbackToken = 0;
    this.analyserReady = false;
    this.voicePlayback = null;
    this.voiceRequest = 0;
    this.song.addEventListener('timeupdate', () => this.onTime(this.song.currentTime, this.song.duration || 0));
    this.song.addEventListener('loadedmetadata', () => {
      this.onTime(this.song.currentTime, this.song.duration || 0);
      this.onState({ loaded: true, duration: this.song.duration || 0 });
    });
    this.song.addEventListener('play', () => this.onState({ playing: true }));
    this.song.addEventListener('pause', () => this.onState({ playing: false }));
    this.song.addEventListener('ended', () => this.onEnded());
    this.song.addEventListener('error', () => this.onError(new Error('歌曲音轨加载失败')));
    this.voice.addEventListener('ended', () => {
      if (this.voice.ended) this.finishVoice(this.voiceRequest, 'ended');
    });
    this.voice.addEventListener('error', () => {
      if (this.voice.error) this.finishVoice(this.voiceRequest, 'error');
    });
  }

  finishVoice(request, reason) {
    const playback = this.voicePlayback;
    if (!playback || request !== playback.request) return;
    this.voicePlayback = null;
    this.detachAnalyser(playback.actor);
    if (playback.duck) this.duckSong(false);
    playback.onFinish?.(reason);
  }

  ensureContext() {
    if (this.context) {
      if (this.context.state === 'suspended') this.context.resume().catch(() => {});
      return this.context;
    }
    const Ctx = window.AudioContext || window.webkitAudioContext;
    if (!Ctx) return null;
    try {
      const context = new Ctx();
      this.context = context;
      this.songSource = context.createMediaElementSource(this.song);
      this.songAnalyser = context.createAnalyser();
      this.songAnalyser.fftSize = 1024;
      this.songAnalyser.smoothingTimeConstant = 0.72;
      this.songGain = context.createGain();
      this.songGain.gain.value = this.volume;
      this.fadeGain = context.createGain();
      this.fadeGain.gain.value = this.fadeLevel;
      this.songSource.connect(this.songAnalyser);
      this.songAnalyser.connect(this.songGain);
      this.songGain.connect(this.fadeGain);
      this.fadeGain.connect(context.destination);

      this.voiceSource = context.createMediaElementSource(this.voice);
      this.voiceAnalyser = context.createAnalyser();
      this.voiceAnalyser.fftSize = 1024;
      this.voiceAnalyser.smoothingTimeConstant = 0.72;
      this.voiceGain = context.createGain();
      this.voiceGain.gain.value = Math.min(1, this.volume + 0.08);
      // Once the graph owns the output, the media elements must run at unity.
      this.song.volume = 1;
      this.voice.volume = 1;
      this.voiceSource.connect(this.voiceAnalyser);
      this.voiceAnalyser.connect(this.voiceGain);
      this.voiceGain.connect(context.destination);
      this.analyserReady = true;
      if (context.state === 'suspended') context.resume().catch(() => {});
      return context;
    } catch (error) {
      console.warn('[audio] WebAudio graph unavailable; using element playback only', error);
      this.context = null;
      return null;
    }
  }

  setVolume(value) {
    this.volume = Math.min(1, Math.max(0, Number(value) || 0));
    if (this.songGain) this.duckSong(Boolean(this.voicePlayback?.duck));
    if (this.voiceGain) this.voiceGain.gain.value = Math.min(1, this.volume + 0.08);
    this.song.volume = this.analyserReady ? 1 : this.volume * this.fadeLevel;
    this.voice.volume = this.analyserReady ? 1 : this.volume;
  }

  duckSong(on) {
    if (!this.songGain || !this.context) return;
    const target = on ? this.volume * 0.22 : this.volume;
    try {
      this.songGain.gain.setTargetAtTime(target, this.context.currentTime, 0.14);
    } catch {
      this.songGain.gain.value = target;
    }
  }

  setSong(url, { autoplay = false } = {}) {
    this.ensureContext();
    this.playbackToken += 1;
    this.fadeToken += 1;
    this.song.pause();
    if (url) this.song.src = url;
    else this.song.removeAttribute('src');
    this.song.load();
    if (autoplay) this.playSong().catch(() => {});
  }

  setFadeEnabled(enabled) {
    this.fadeEnabled = Boolean(enabled);
    this.fadeToken += 1;
    this.fadeLevel = 1;
    if (this.fadeGain && this.context) {
      const now = this.context.currentTime;
      this.fadeGain.gain.cancelScheduledValues(now);
      this.fadeGain.gain.setValueAtTime(1, now);
    }
    this.song.volume = this.analyserReady ? 1 : this.volume;
  }

  /** Ramp the song-only gain so pause/play never clicks. */
  fadeTo(target) {
    const token = ++this.fadeToken;
    const ms = this.fadeMs;
    if (!this.fadeEnabled) {
      this.fadeLevel = 1;
      if (this.fadeGain && this.context) {
        const now = this.context.currentTime;
        this.fadeGain.gain.cancelScheduledValues(now);
        this.fadeGain.gain.setValueAtTime(1, now);
      }
      this.song.volume = this.analyserReady ? 1 : this.volume;
      return Promise.resolve();
    }
    if (this.fadeGain && this.context) {
      this.fadeLevel = target;
      const now = this.context.currentTime;
      const gain = this.fadeGain.gain;
      gain.cancelScheduledValues(now);
      gain.setValueAtTime(gain.value, now);
      gain.linearRampToValueAtTime(target, now + ms / 1000);
    } else {
      const from = this.volume ? Number(this.song.volume) / this.volume : 0;
      const start = performance.now();
      const tick = (now) => {
        if (token !== this.fadeToken) return;
        const progress = Math.min(1, (now - start) / ms);
        this.fadeLevel = from + (target - from) * progress;
        this.song.volume = Math.max(0, Math.min(1, this.volume * this.fadeLevel));
        if (progress < 1) requestAnimationFrame(tick);
      };
      requestAnimationFrame(tick);
    }
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  async playSong({ fade = true } = {}) {
    this.ensureContext();
    const token = ++this.playbackToken;
    const fadeOn = this.fadeEnabled && fade;
    if (this.fadeGain && this.context) {
      const now = this.context.currentTime;
      const gain = this.fadeGain.gain;
      gain.cancelScheduledValues(now);
      gain.setValueAtTime(fadeOn ? 0 : 1, now);
    }
    this.fadeLevel = fadeOn ? 0 : 1;
    if (!this.analyserReady) this.song.volume = fadeOn ? 0 : this.volume;
    try {
      await this.song.play();
    } catch (error) {
      // A pause or a source change can abort a pending play request.
      if (error.name !== 'AbortError') this.onError(error);
      return false;
    }
    if (token !== this.playbackToken) return false;
    if (fadeOn) await this.fadeTo(1);
    return token === this.playbackToken;
  }

  async pauseSong({ fade = true } = {}) {
    if (this.song.paused) return;
    const token = ++this.playbackToken;
    if (this.fadeEnabled && fade) {
      await this.fadeTo(0);
      if (token !== this.playbackToken) return;
    }
    this.song.pause();
  }

  toggleSong() {
    if (this.song.paused) return this.playSong();
    return this.pauseSong().then(() => false);
  }

  seek(seconds) {
    if (!Number.isFinite(Number(seconds))) return;
    try {
      this.song.currentTime = Math.max(0, Math.min(this.song.duration || 0, Number(seconds)));
    } catch { /* not ready */ }
    this.onTime(this.song.currentTime, this.song.duration || 0);
  }

  get songTime() { return this.song.currentTime || 0; }
  get songDuration() { return this.song.duration || 0; }

  attachSongAnalyser(actor) {
    if (!actor || this.voicePlayback?.actor === actor) return;
    if (this.songAnalyser) actor.setAnalyser(this.songAnalyser, { active: true, sampleRate: this.context?.sampleRate || 48000 });
    else actor.setAnalyser(null, { active: false });
    actor.setAudioActive(!this.song.paused);
  }

  detachAnalyser(actor) {
    actor?.setAnalyser(null, { active: false });
  }

  get songPlaying() { return !this.song.paused && !this.song.ended; }

  stopVoice(owner) {
    const playback = this.voicePlayback;
    if (owner !== undefined && playback?.owner !== owner) return;
    ++this.voiceRequest;
    try {
      this.voice.pause();
      this.voice.removeAttribute('src');
      this.voice.load();
    } catch { /* media element is closing */ }
    if (playback) this.finishVoice(playback.request, 'cancelled');
  }

  playVoice(url, { owner = null, actor = null, duck = false, rate = 1, onFinish = null } = {}) {
    if (!url) return false;
    this.ensureContext();
    this.stopVoice();
    const request = ++this.voiceRequest;
    this.voicePlayback = { request, owner, actor: null, duck, onFinish };
    this.bindVoiceActor(owner, actor);
    if (duck) this.duckSong(true);
    try {
      this.voice.src = url;
      this.voice.playbackRate = Math.max(0.8, Math.min(1.2, Number(rate) || 1));
      this.voice.volume = this.analyserReady ? 1 : Math.min(1, this.volume + 0.08);
      this.voice.play()?.catch((error) => {
        if (request !== this.voiceRequest) return;
        console.warn('[audio] voice play failed', error);
        this.finishVoice(request, 'error');
      });
      return true;
    } catch (error) {
      console.warn('[audio] voice play failed', error);
      this.finishVoice(request, 'error');
      return false;
    }
  }

  bindVoiceActor(owner, actor) {
    const playback = this.voicePlayback;
    if (!playback || playback.owner !== owner || playback.actor === actor) return;
    this.detachAnalyser(playback.actor);
    playback.actor = actor;
    actor?.setAnalyser(this.voiceAnalyser, {
      active: Boolean(this.voiceAnalyser), sampleRate: this.context?.sampleRate || 48000,
    });
  }

  destroy() {
    this.stopVoice();
    this.song.pause();
    this.song.src = '';
    this.context?.close?.().catch(() => {});
    this.context = null;
  }
}
