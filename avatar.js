// =====================================================================
//  LUMEN COMPANION ARCHITECTURE  (Phase 1 — scaffolding only)
//  ---------------------------------------------------------------
//  This module turns the informal `data-status` blob into a named,
//  provider-agnostic companion architecture. It intentionally ships
//  NO real avatar, lip-sync, or TTS changes — only the seams that a
//  real character (Phase 2) will plug into:
//
//    AvatarStateMachine  — the six-state affect machine
//    AvatarProvider      — interface every avatar renderer implements
//    PlaceholderAvatar…  — the current blob, reflecting state to the DOM
//    LipSyncEngine       — interface (Rhubarb / Oculus / Audio2Face later)
//    NullLipSyncEngine   — no-op default
//    AvatarController    — the public API the app talks to
//
//  Loaded BEFORE the main application script. Everything is wrapped in
//  an IIFE so the ONLY global it exposes is `window.Lumen`. If this file
//  fails to load, index.html's setStatus() shim falls back to writing
//  `#app[data-status]` directly, so chat, mic and TTS keep working.
// =====================================================================
(function(){
  'use strict';

  // The canonical set of affect states. Order is documentation only.
  const AVATAR_STATES = Object.freeze({
    IDLE:        'idle',
    LISTENING:   'listening',
    THINKING:    'thinking',
    SPEAKING:    'speaking',
    CELEBRATING: 'celebrating',
    ENCOURAGING: 'encouraging'
  });

  // Declared transition graph. Kept permissive by default (strict:false) so
  // existing call sites can't break; the graph documents intended flow and
  // lets Phase 2 opt into strict enforcement.
  const AVATAR_TRANSITIONS = Object.freeze({
    idle:        ['listening', 'thinking', 'speaking', 'celebrating', 'encouraging'],
    listening:   ['thinking', 'speaking', 'idle'],
    thinking:    ['speaking', 'encouraging', 'celebrating', 'idle'],
    speaking:    ['idle', 'listening', 'celebrating', 'encouraging'],
    celebrating: ['idle', 'listening', 'speaking'],
    encouraging: ['idle', 'listening', 'speaking']
  });

  // ---- AvatarStateMachine: a real, minimal state machine -------------
  class AvatarStateMachine {
    constructor({ initial = AVATAR_STATES.IDLE, strict = false } = {}){
      this.state = initial;
      this.strict = strict;
      this._subs = new Set();
    }
    onChange(fn){ this._subs.add(fn); return () => this._subs.delete(fn); }
    can(next){
      const allowed = AVATAR_TRANSITIONS[this.state] || [];
      return next === this.state || allowed.indexOf(next) !== -1;
    }
    transition(next){
      if (!Object.values(AVATAR_STATES).includes(next)){
        console.warn('[avatar] unknown state:', next); return false;
      }
      if (this.strict && !this.can(next)){
        console.warn('[avatar] illegal transition', this.state, '->', next); return false;
      }
      const prev = this.state;
      this.state = next;
      this._subs.forEach(fn => { try { fn(next, prev); } catch(e){ console.error(e); } });
      return true;
    }
  }

  // ---- AvatarProvider: the renderer contract -------------------------
  // A provider owns HOW the avatar looks. Phase 2 implementations
  // (Live2D, Ready Player Me, Three.js, custom) subclass this. The
  // controller never assumes anything beyond these methods.
  class AvatarProvider {
    mount(/* HTMLElement */){}          // attach/prepare the avatar
    setState(/* state */){}             // reflect an affect state
    setMouthOpenness(/* 0..1 */){}      // drive the mouth (lip-sync feeds this)
    setViseme(/* visemeId */){}         // optional richer mouth shapes
    destroy(){}                          // tear down
  }

  // The only concrete provider in Phase 1: the existing SVG blob. It is a
  // deliberate placeholder — it reflects state to `#app[data-status]` so
  // all current CSS animations keep working, and swallows lip-sync frames.
  class PlaceholderAvatarProvider extends AvatarProvider {
    constructor(rootEl){ super(); this.root = rootEl; }
    mount(rootEl){ if (rootEl) this.root = rootEl; }
    setState(state){ if (this.root) this.root.dataset.status = state; }
    setMouthOpenness(){ /* no mouth to drive yet */ }
    setViseme(){ /* no visemes yet */ }
    destroy(){ /* nothing to release */ }
  }

  // ---- LipSyncEngine: the mouth-timing contract ----------------------
  // Later backends: Rhubarb Lip Sync, Oculus LipSync, NVIDIA Audio2Face.
  // Each emits mouth-openness / viseme frames the controller forwards to
  // the active provider. Phase 1 ships only the interface + a no-op.
  class LipSyncEngine {
    constructor(){ this.onFrame = null; }   // (openness:0..1, visemeId?) => void
    async analyze(/* audio */){ return null; }   // optional pre-compute
    start(/* HTMLAudioElement */){}               // begin emitting frames
    stop(){}                                       // stop + reset mouth
  }
  class NullLipSyncEngine extends LipSyncEngine {
    start(){ if (this.onFrame) this.onFrame(0); }
    stop(){ if (this.onFrame) this.onFrame(0); }
  }

  // ---- AvatarController: the public API ------------------------------
  // The app talks only to this. It owns the state machine, forwards state
  // to the provider, and wires lip-sync frames to the provider's mouth.
  // Swapping the avatar in Phase 2 = passing a different provider here.
  class AvatarController {
    constructor({ provider, lipSync, machine } = {}){
      this.provider = provider || new AvatarProvider();
      this.lipSync  = lipSync  || new NullLipSyncEngine();
      this.machine  = machine  || new AvatarStateMachine();
      this.machine.onChange((state) => this.provider.setState(state));
      this.lipSync.onFrame = (openness, viseme) => {
        this.provider.setMouthOpenness(openness);
        if (viseme != null) this.provider.setViseme(viseme);
      };
    }
    mount(el){ this._el = el; this.provider.mount(el); this.provider.setState(this.machine.state); return this; }

    // Swap the avatar renderer at runtime (orb → real face → future 3D). This is
    // the whole point of the provider seam: Phase 3 plugs a character in here
    // without touching the state machine or any call site.
    setProvider(provider){
      this.provider = provider;
      this.lipSync.onFrame = (openness, viseme) => {
        this.provider.setMouthOpenness(openness);
        if (viseme != null) this.provider.setViseme(viseme);
      };
      if (this._el) this.provider.mount(this._el);
      this.provider.setState(this.machine.state);
      return this;
    }
    get state(){ return this.machine.state; }

    // Generic entry used by the app's setStatus shim.
    to(state){ return this.machine.transition(state); }

    // Named affordances from the Phase 1 spec.
    idle(){ this.lipSync.stop(); return this.to(AVATAR_STATES.IDLE); }
    listen(){ return this.to(AVATAR_STATES.LISTENING); }
    think(){ return this.to(AVATAR_STATES.THINKING); }
    speak(/* audioEl */ audioEl){
      const ok = this.to(AVATAR_STATES.SPEAKING);
      if (audioEl) this.lipSync.start(audioEl);
      return ok;
    }
    stopSpeaking(){ this.lipSync.stop(); return this.to(AVATAR_STATES.IDLE); }
    celebrate(){ return this.to(AVATAR_STATES.CELEBRATING); }
    encourage(){ return this.to(AVATAR_STATES.ENCOURAGING); }
  }

  // ---- Companion initialization --------------------------------------
  // Resolve the existing blob element ourselves (this script runs after the
  // #app markup is in the DOM but before the main app script). If it isn't
  // found we still export the classes so nothing throws.
  const appEl = document.getElementById('app');
  const avatar = new AvatarController({
    provider: new PlaceholderAvatarProvider(appEl),
    lipSync: new NullLipSyncEngine(),
    machine: new AvatarStateMachine({ initial: AVATAR_STATES.IDLE, strict: false })
  }).mount(appEl);

  // The deliberate public contract. This is the ONLY global this file adds.
  window.Lumen = Object.assign(window.Lumen || {}, {
    AVATAR_STATES, AVATAR_TRANSITIONS,
    AvatarStateMachine, AvatarProvider, PlaceholderAvatarProvider,
    LipSyncEngine, NullLipSyncEngine, AvatarController,
    avatar
  });
})();
