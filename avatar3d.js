// =====================================================================
//  LUMEN 3D AVATAR  (Phase 3 — real 3D character)
//  ---------------------------------------------------------------
//  A concrete AvatarProvider that renders a real 3D character with
//  Three.js and drives it from the same state machine as the 2D face.
//  It is deliberately DEFENSIVE: it only swaps itself in AFTER the model
//  has loaded successfully, and any failure (no WebGL, CDN blocked, model
//  error) simply leaves the existing 2D face in place. So it can enhance
//  the app but never break it.
//
//  The model is a placeholder sci-fi character (bundled in /models). When
//  a realistic Ready Player Me avatar URL is available, only MODEL_URL and
//  a little of the morph/animation mapping change — the seam stays.
// =====================================================================
import * as THREE from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';

(function(){
  const MODEL_URL = 'models/RobotExpressive.glb';

  function hasWebGL(){
    try {
      const c = document.createElement('canvas');
      return !!(window.WebGLRenderingContext && (c.getContext('webgl') || c.getContext('experimental-webgl')));
    } catch(e){ return false; }
  }

  function whenReady(cb, tries){
    tries = tries || 0;
    if (window.Lumen && window.Lumen.avatar && document.getElementById('coreWrap')) return cb();
    if (tries > 60) return;
    setTimeout(() => whenReady(cb, tries + 1), 100);
  }

  whenReady(function(){
    if (!hasWebGL()){ console.warn('[avatar3d] no WebGL — keeping 2D face'); return; }

    const wrap = document.getElementById('coreWrap');
    const appEl = document.getElementById('app');
    let W = wrap.clientWidth || 184, H = wrap.clientHeight || 184;

    const renderer = new THREE.WebGLRenderer({ alpha: true, antialias: true });
    renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    renderer.setSize(W, H);
    const cv = renderer.domElement;
    Object.assign(cv.style, {
      position: 'absolute', inset: '0', width: '100%', height: '100%',
      pointerEvents: 'none', opacity: '0', transition: 'opacity .6s ease'
    });

    const scene = new THREE.Scene();
    const camera = new THREE.PerspectiveCamera(28, W / H, 0.1, 100);
    scene.add(new THREE.AmbientLight(0xffffff, 1.5));
    const key = new THREE.DirectionalLight(0xffe9ff, 2.4); key.position.set(1.5, 3, 2.5); scene.add(key);
    const rim = new THREE.DirectionalLight(0x9a86ff, 1.8); rim.position.set(-2, 1.5, -1.5); scene.add(rim);

    new GLTFLoader().load(MODEL_URL, function(gltf){
      try {
        const model = gltf.scene;
        scene.add(model);

        // ---- auto-frame the head/upper body from the model's bounding box,
        //      so it can never come out tiny, huge, or off-centre ----
        const box = new THREE.Box3().setFromObject(model);
        const size = box.getSize(new THREE.Vector3());
        const center = box.getCenter(new THREE.Vector3());
        const headY = box.max.y - size.y * 0.14;
        const target = new THREE.Vector3(center.x, headY, center.z);
        const focusH = size.y * 0.44;                          // show head + shoulders
        const dist = (focusH / 2) / Math.tan(THREE.MathUtils.degToRad(camera.fov / 2));
        camera.position.set(center.x, headY, box.max.z + dist * 1.1);
        camera.near = Math.max(0.01, dist * 0.05); camera.far = dist * 40; camera.updateProjectionMatrix();
        camera.lookAt(target);

        // ---- face morphs (RobotExpressive: Angry / Surprised / Sad) ----
        let faceMesh = null;
        model.traverse(o => { if (o.isMesh && o.morphTargetDictionary && !faceMesh) faceMesh = o; });
        const dict = (faceMesh && faceMesh.morphTargetDictionary) || {};
        const mouthKey = ('Surprised' in dict) ? 'Surprised' : null;   // opens the mouth
        function setMorph(name, v){
          if (faceMesh && name && name in dict) faceMesh.morphTargetInfluences[dict[name]] = Math.max(0, Math.min(1, v));
        }

        // ---- animation mixer + clip helpers ----
        const mixer = new THREE.AnimationMixer(model);
        const byName = {}; (gltf.animations || []).forEach(c => byName[c.name] = c);
        let current = null;
        function play(name, loop){
          const clip = byName[name]; if (!clip) return;
          const act = mixer.clipAction(clip);
          act.reset();
          act.setLoop(loop ? THREE.LoopRepeat : THREE.LoopOnce, loop ? Infinity : 1);
          act.clampWhenFinished = !loop;
          if (current && current !== act) current.fadeOut(0.3);
          act.fadeIn(0.3).play();
          current = act;
        }
        const idle = () => play(byName['Idle'] ? 'Idle' : Object.keys(byName)[0], true);
        idle();
        mixer.addEventListener('finished', () => idle());   // one-shot emotes return to idle

        // ---- talking mouth + render loop ----
        let talking = false, phase = 0, mouth = 0;
        const clock = new THREE.Clock();
        (function loop(){
          requestAnimationFrame(loop);
          const dt = Math.min(clock.getDelta(), 0.05);
          mixer.update(dt);
          if (talking){ phase += 0.5; mouth = 0.35 + 0.4 * Math.abs(Math.sin(phase)); }
          else mouth = Math.max(0, mouth - dt * 5);
          if (mouthKey) setMorph(mouthKey, mouth);
          renderer.render(scene, camera);
        })();

        // ---- insert the canvas, keep the sci-fi glow, hide the 2D face ----
        wrap.insertBefore(cv, wrap.querySelector('.wake-overlay'));
        const faceG = wrap.querySelector('.face'); if (faceG) faceG.style.opacity = '0';
        setTimeout(() => { cv.style.opacity = '1'; }, 60);

        window.addEventListener('resize', () => {
          W = wrap.clientWidth || 184; H = wrap.clientHeight || 184;
          renderer.setSize(W, H); camera.aspect = W / H; camera.updateProjectionMatrix();
        });

        // ---- the provider: same contract as the 2D face ----
        const emoteFor = { celebrating: 'Wave', encouraging: 'ThumbsUp' };
        window.Lumen.avatar.setProvider({
          mount(){},
          setState(state){
            appEl.dataset.status = state;                 // keep CSS state tints working
            talking = (state === 'speaking');
            setMorph('Sad', state === 'thinking' ? 0.25 : 0);
            if (emoteFor[state] && byName[emoteFor[state]]) play(emoteFor[state], false);
          },
          setMouthOpenness(v){ if (!talking && mouthKey) setMorph(mouthKey, v); },
          setViseme(){},
          destroy(){}
        });
        console.log('[avatar3d] 3D avatar active');
      } catch(err){
        console.warn('[avatar3d] setup error — keeping 2D face:', err);
      }
    }, undefined, function(err){
      console.warn('[avatar3d] model failed to load — keeping 2D face:', err);
    });
  });
})();
