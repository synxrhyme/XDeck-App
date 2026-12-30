// 3D model of the XDeck: press a key (raycast) -> key goes down until release -> onKeyClick(btn). LEDs mirror the device.
import * as THREE from "three";
import { GLTFLoader } from "three/addons/loaders/GLTFLoader.js";
import { OrbitControls } from "three/addons/controls/OrbitControls.js";
import { RoomEnvironment } from "three/addons/environments/RoomEnvironment.js";
import { EffectComposer } from "three/addons/postprocessing/EffectComposer.js";
import { RenderPass } from "three/addons/postprocessing/RenderPass.js";
import { UnrealBloomPass } from "three/addons/postprocessing/UnrealBloomPass.js";
import { FullScreenQuad } from "three/addons/postprocessing/Pass.js";
import { HorizontalBlurShader } from "three/addons/shaders/HorizontalBlurShader.js";
import { VerticalBlurShader } from "three/addons/shaders/VerticalBlurShader.js";
import { OutputPass } from "three/addons/postprocessing/OutputPass.js";
import { TexturePass } from "three/addons/postprocessing/TexturePass.js";
import { LineSegments2 } from "three/addons/lines/LineSegments2.js";
import { LineSegmentsGeometry } from "three/addons/lines/LineSegmentsGeometry.js";
import { LineMaterial } from "three/addons/lines/LineMaterial.js";

const KEY_TRAVEL = 0.1;    // model units; the model is in mm * 0.034, so ~3 mm
const CLICK_MS = 80;       // down, then the same back up
const LED_FADE_MS = 125;   // same linear fade as the firmware (updateLeds)
const BUTTON_LEDS = [0, 1, 2, 3, 11, 10, 9, 8];   // firmware BUTTON_LEDS: strip snakes from top left; 0-3 above row 1, 8-11 below row 2
const BG_LEDS = [4, 5, 6, 7];                     // background row between the key rows, right to left
const GLOW_HDR = 2;        // glow brighter than white, so only the LEDs pass the bloom threshold
const KEY_LED_DIM = 0.35;  // key LEDs lie open in front of/behind the rows, the background LEDs are half hidden by keycaps: dim them to match
const MM = 0.034;          // model units per millimetre
const DESK_GAP = 150 * MM; // the deck floats 15 cm above the desk
const DAMPING_PER_60FPS = 0.1;   // orbit damping as it feels at 60 fps, at any frame rate
const DECOR_SCALE = 0.4;    // desk decoration is shrunk, real sizes dwarf the small deck
const BG_DOWNSCALE = 8;    // background is rendered at 1/8 resolution ...
const BG_BLUR_PASSES = 4;  // ... and blurred again, so the desk can only be guessed

export async function createDeckScene(canvas, { glb, onKeyClick, onKeyPress, onFrame }) {
    const renderer = new THREE.WebGLRenderer({ canvas, antialias: true });
    renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
    renderer.toneMapping = THREE.ACESFilmicToneMapping;

    const scene = new THREE.Scene();
    scene.environment = new THREE.PMREMGenerator(renderer).fromScene(new RoomEnvironment(), 0.04).texture;
    scene.environmentIntensity = 0.35;
    const sun = new THREE.DirectionalLight(0xffffff, 1.2);
    sun.position.set(2, 6, 4);
    scene.add(sun);

    const gltf = await new GLTFLoader().parseAsync(glb, "");   // glb = ArrayBuffer (fetch of file:// is unreliable in Electron)
    const model = gltf.scene;
    const box = new THREE.Box3().setFromObject(model);
    const size = box.getSize(new THREE.Vector3()).length();
    model.position.sub(box.getCenter(new THREE.Vector3()));
    scene.add(model);
    model.updateMatrixWorld(true);

    // Keycaps are separate meshes; their number comes from the nearest "Switch N" node, not from the mesh name.
    // The GLB numbers row 2 left to right (5-8), the device right to left (8-5): Switch N -> button 13 - N.
    const switches = [];
    let caseTop = null;
    model.traverse((o) => {
        const m = /^Switch[ _](\d)$/.exec(o.name);
        if (m) { switches.push({ btn: +m[1] <= 4 ? +m[1] : 13 - m[1], node: o, pos: o.getWorldPosition(new THREE.Vector3()) }); }
        if (o.isMesh && /^Stream[ _]Deck[ _]Case[ _]Oben/.test(o.name)) { caseTop = o; }
    });
    // The GLB materials are placeholders (plain white, metallic): dark plastic case and light keycaps, so the LEDs carry the colour.
    const plastic = new THREE.MeshStandardMaterial({ color: 0x1c1c20, roughness: 0.55, metalness: 0 });
    const keycapMat = new THREE.MeshStandardMaterial({ color: 0xb4b4ba, roughness: 0.45, metalness: 0 });
    // Real switches (brown MX): clear top housing, brown stem showing through, opaque beige-grey bottom housing.
    const switchBottomMat = new THREE.MeshStandardMaterial({ color: 0xa09e99, roughness: 0.6, metalness: 0 });
    // cheap acrylic, not solid glass: thin and milky. Low roughness + no thickness: rough/thick transmission samples blurred,
    // offset mips of the screen and smears the bright keycap into the housing as a pixelated white patch.
    const switchTopMat = new THREE.MeshPhysicalMaterial({ color: 0xeef1f4, metalness: 0, roughness: 0.06, transmission: 0.85, ior: 1.49, thickness: 0, specularIntensity: 0.5 });
    const stemMat = new THREE.MeshStandardMaterial({ color: 0x4f3420, roughness: 0.55, metalness: 0 });
    model.traverse((o) => {
        if (o.isMesh && /^Stream[ _]Deck[ _]Case/.test(o.name)) { o.material = plastic; }
        else if (o.isMesh && o.name.startsWith("Keycap")) { o.material = keycapMat; }
        // USB socket metal is mirror-like and its highlight blooms: rougher and less reflective keeps it subtle.
        if (/^Usb[ _]C$/.test(o.name)) {
            o.traverse((m) => {
                if (!m.isMesh) { return; }
                m.material = m.material.clone();
                m.material.roughness = Math.max(m.material.roughness, 0.6);
                m.material.envMapIntensity = 0.3;
            });
        }
    });
    const keys = {};
    model.traverse((o) => {
        if (!o.isMesh || !o.name.startsWith("Keycap")) { return; }
        const c = new THREE.Box3().setFromObject(o).getCenter(new THREE.Vector3());
        const sw = switches.reduce((a, b) => (Math.hypot(a.pos.x - c.x, a.pos.z - c.z) < Math.hypot(b.pos.x - c.x, b.pos.z - c.z) ? a : b));
        o.userData.btn = sw.btn;
        keys[sw.btn] = { mesh: o, baseY: o.position.y, press: 0, x: c.x, z: c.z, tween: null, switchNode: sw.node };
    });
    // Switch parts from top to bottom: stem, top housing, bottom housing, pins. The stem rides along with its keycap,
    // otherwise it pokes through the cap when pressed.
    const top = (m) => new THREE.Box3().setFromObject(m).max.y;
    for (const k of Object.values(keys)) {
        const parts = [];
        k.switchNode.traverse((m) => { if (m.isMesh) { parts.push(m); } });
        parts.sort((a, b) => top(b) - top(a));
        const [stem, housingTop, ...rest] = parts;
        stem.material = stemMat;
        // The GLB stem is only the cross; the real brown stem body reaches down inside the clear housing (switch-local units, -z = up).
        const body = new THREE.Mesh(new THREE.BoxGeometry(0.0075, 0.0065, 0.0055), stemMat);
        body.position.set(0, -0.001, -0.00375);
        stem.add(body);
        housingTop.material = switchTopMat;
        rest.forEach((m) => { m.material = switchBottomMat; });
        k.mesh.attach(stem);
    }
    // Black X on the keycap being edited: half the cap's width, rides along with the key. LineMaterial: width in screen pixels.
    const markMat = new LineMaterial({ color: 0x000000, linewidth: 5 });
    for (const k of Object.values(keys)) {
        const box = new THREE.Box3().setFromObject(k.mesh), c = box.getCenter(new THREE.Vector3());
        const h = (box.max.x - box.min.x) / 4, y = box.max.y + 0.005;
        const geo = new LineSegmentsGeometry().setPositions([c.x - h, y, c.z - h, c.x + h, y, c.z + h, c.x - h, y, c.z + h, c.x + h, y, c.z - h]);
        k.mark = new LineSegments2(geo, markMat);
        k.mark.visible = false;
        k.mesh.attach(k.mark);
    }
    console.assert(Object.keys(keys).length == 8, "xdeck.glb: expected 8 keycaps mapped to Switch 1-8", Object.keys(keys));

    // LEDs sit under the plastic top: a soft additive glow on the surface plus a small point light for spill.
    const glowTex = radialTexture();
    const surfaceY = new THREE.Box3().setFromObject(caseTop).max.y + 0.004;
    const row1 = (keys[1].z + keys[4].z) / 2, row2 = (keys[5].z + keys[8].z) / 2, half = (row2 - row1) / 2;
    const leds = [];
    function addLed(index, x, z) {
        const color = new THREE.Color(0, 0, 0);
        const glow = new THREE.Mesh(
            new THREE.PlaneGeometry(half * 1.9, half * 1.3).rotateX(-Math.PI / 2),
            new THREE.MeshBasicMaterial({ map: glowTex, color, transparent: true, blending: THREE.AdditiveBlending, depthWrite: false, toneMapped: false }),
        );
        glow.position.set(x, surfaceY, z);
        const light = new THREE.PointLight(color, 0, half * 3, 2);
        light.position.set(x, surfaceY + 0.06, z);
        scene.add(glow, light);
        leds[index] = { color, glow, light, tween: null };
    }
    for (let b = 1; b <= 8; b++) { addLed(BUTTON_LEDS[b - 1], keys[b].x, b <= 4 ? row1 - half : row2 + half); }
    BG_LEDS.forEach((led, i) => addLed(led, keys[4 - i].x, row1 + half));

    // Background (desk + decoration) is its own scene: rendered small, blurred, and used as the deck scene's background.
    // So the deck itself stays 100 % sharp at any zoom, unlike a depth-based depth of field.
    const deckBox = new THREE.Box3().setFromObject(model);
    const bgScene = createBackground(deckBox.min.y - DESK_GAP, deckBox, glowTex, scene.environment, size, renderer);
    const bgTargets = [0, 1].map(() => new THREE.WebGLRenderTarget(1, 1, { type: THREE.HalfFloatType }));
    // built like three's ShaderPass (own uniform copy, no depth test); passing the shader object as is rendered all black
    const blurQuad = (shader) => new FullScreenQuad(new THREE.ShaderMaterial({
        ...shader, uniforms: THREE.UniformsUtils.clone(shader.uniforms), depthTest: false, depthWrite: false,
    }));
    const hBlur = blurQuad(HorizontalBlurShader), vBlur = blurQuad(VerticalBlurShader);
    function renderBackground() {
        const [a, b] = bgTargets;
        renderer.setRenderTarget(a);
        renderer.render(bgScene, camera);
        for (let i = 0; i < BG_BLUR_PASSES; i++) {
            hBlur.material.uniforms.tDiffuse.value = a.texture;
            hBlur.material.uniforms.h.value = 1 / a.width;
            renderer.setRenderTarget(b);
            hBlur.render(renderer);
            vBlur.material.uniforms.tDiffuse.value = b.texture;
            vBlur.material.uniforms.v.value = 1 / a.height;
            renderer.setRenderTarget(a);
            vBlur.render(renderer);
        }
        renderer.setRenderTarget(null);
    }

    const camera = new THREE.PerspectiveCamera(35, 1, 0.05, size * 30);
    // steep enough to see the LEDs between the key rows; starts at the old maximum zoom-out distance
    camera.position.set(0, 1.25, 0.6).setLength(size * 2.2);
    const controls = new OrbitControls(camera, canvas);
    Object.assign(controls, {
        enableDamping: true, rotateSpeed: 0.4, zoomSpeed: 0.5, enablePan: false,
        minDistance: size * 0.8, maxDistance: size * 4.4,     // never inside the model, never lost in the distance
        minPolarAngle: 0.05, maxPolarAngle: Math.PI * 0.45,   // never from below the desk
    });

    // The composer renders off-screen, where the canvas' `antialias` does not apply: give its target 4x MSAA explicitly.
    const composer = new EffectComposer(renderer, new THREE.WebGLRenderTarget(1, 1, { samples: 4, type: THREE.HalfFloatType }));
    composer.addPass(new TexturePass(bgTargets[0].texture));
    const deckPass = new RenderPass(scene, camera);
    deckPass.clear = false;        // draw the deck over the blurred background ...
    deckPass.clearDepth = true;    // ... but never against the previous frame's depth
    composer.addPass(deckPass);
    const bloom = new UnrealBloomPass(new THREE.Vector2(1, 1), 0.8, 0.5, 0.95);
    composer.addPass(bloom);
    composer.addPass(new OutputPass());

    // Render on demand only: orbit damping, tweens and resizes request frames; an idle model costs nothing.
    const tweens = new Set();
    let frame = 0;
    function requestRender() { if (!frame) { frame = requestAnimationFrame(render); } }
    // OrbitControls damps per update() call, and its pointer handlers call update() on every mouse event; with a frame
    // rate that varies by view (background cost), orbiting then speeds up and slows down. So pointer events only request
    // a frame, and the one real update per frame gets a damping factor scaled to the frame time.
    const orbitUpdate = controls.update.bind(controls);
    controls.update = () => { requestRender(); return false; };
    let lastFrame = performance.now();
    function render() {
        frame = 0;
        const dt = Math.min((performance.now() - lastFrame) / 1000, 1 / 30);   // after idle, count as one short frame
        lastFrame = performance.now();
        controls.dampingFactor = 1 - Math.pow(1 - DAMPING_PER_60FPS, dt * 60);
        const now = performance.now();
        for (const t of tweens) {
            const k = Math.min(1, (now - t.start) / t.ms);
            t.step(k);
            if (k == 1) { tweens.delete(t); t.done(); }
        }
        if (tweens.size) { requestRender(); }
        orbitUpdate();
        renderBackground();
        composer.render();
        onFrame?.();
    }
    controls.addEventListener("change", requestRender);
    // A new tween on the same target replaces the old one (resolving it, so awaiting code never hangs).
    function tween(owner, ms, step) {
        if (owner.tween) { tweens.delete(owner.tween); owner.tween.done(); }
        return new Promise((done) => {
            owner.tween = { start: performance.now(), ms, step, done: () => { owner.tween = null; done(); } };
            tweens.add(owner.tween);
            requestRender();
        });
    }

    function moveKey(btn, to, ms) {
        const k = keys[btn], from = k.press;
        return tween(k, ms, (t) => { k.press = from + (to - from) * t; k.mesh.position.y = k.baseY - KEY_TRAVEL * k.press; });
    }
    function fadeLed(index, target) {
        const led = leds[index], from = led.color.clone(), dim = BG_LEDS.includes(index) ? 1 : KEY_LED_DIM;
        return tween(led, LED_FADE_MS, (t) => {
            led.color.lerpColors(from, target, t);
            led.glow.material.color.copy(led.color).multiplyScalar(GLOW_HDR * dim);
            led.light.color.copy(led.color);
            led.light.intensity = 0.6 * dim * Math.max(led.color.r, led.color.g, led.color.b);
        });
    }

    let clicking = false;
    async function clickKey(btn) {
        if (clicking || !keys[btn]) { return; }
        clicking = true;
        await moveKey(btn, 1, CLICK_MS);
        await moveKey(btn, 0, CLICK_MS);
        clicking = false;
        onKeyClick(btn);
    }

    const raycaster = new THREE.Raycaster();
    const keyMeshes = Object.values(keys).map((k) => k.mesh);
    function pick(e) {
        const r = canvas.getBoundingClientRect();
        raycaster.setFromCamera(new THREE.Vector2(((e.clientX - r.left) / r.width) * 2 - 1, -((e.clientY - r.top) / r.height) * 2 + 1), camera);
        return raycaster.intersectObjects(keyMeshes, false)[0]?.object.userData.btn;
    }
    // Mouse = real key: down on press, up on release (so the LED fade can be watched); the panel opens after release.
    let down = null;
    canvas.addEventListener("pointerdown", (e) => {
        down = { x: e.clientX, y: e.clientY, btn: pick(e) };
        if (down.btn) { moveKey(down.btn, 1, CLICK_MS); onKeyPress?.(down.btn, true); }
    });
    async function release(e) {
        if (!down) { return; }
        const { btn, x, y } = down;
        down = null;
        if (!btn) { return; }
        onKeyPress?.(btn, false);
        await moveKey(btn, 0, CLICK_MS);
        // a drag is orbiting, not a click
        if (e.type == "pointerup" && Math.hypot(e.clientX - x, e.clientY - y) < 5 && pick(e) == btn) { onKeyClick(btn); }
    }
    canvas.addEventListener("pointerup", release);
    canvas.addEventListener("pointercancel", release);
    canvas.addEventListener("pointermove", (e) => { if (!e.buttons) { canvas.style.cursor = pick(e) ? "pointer" : ""; } });

    new ResizeObserver(() => {
        const w = canvas.clientWidth, h = canvas.clientHeight;
        if (!w || !h) { return; }
        renderer.setSize(w, h, false);
        composer.setSize(w, h);
        markMat.resolution.set(w, h);
        const pr = renderer.getPixelRatio();
        bgTargets.forEach((t) => t.setSize(Math.ceil(w * pr / BG_DOWNSCALE), Math.ceil(h * pr / BG_DOWNSCALE)));
        camera.aspect = w / h;
        camera.updateProjectionMatrix();
        // setSize clears the canvas; draw right away (before paint), or the panel slide shows black frames
        cancelAnimationFrame(frame);
        render();
    }).observe(canvas);

    return {
        clickKey,
        // Mirror of the firmware LED logic: base colour, fade colour while pressed, background on LEDs 4-7.
        setLed: (index, rgb) => fadeLed(index, toColor(rgb)),
        setBackground: (rgb) => BG_LEDS.forEach((i) => fadeLed(i, toColor(rgb))),
        buttonLed: (btn) => BUTTON_LEDS[btn - 1],
        // X on the selected key (null: none)
        setSelected: (btn) => { Object.entries(keys).forEach(([b, k]) => { k.mark.visible = b == btn; }); requestRender(); },
        // Live press from the device: the key goes down and stays down while held.
        setKeyDown: (btn, isDown) => moveKey(btn, isDown ? 1 : 0, CLICK_MS),
    };
}

function toColor(rgb) {
    return rgb ? new THREE.Color().setRGB(rgb.r / 255, rgb.g / 255, rgb.b / 255, THREE.SRGBColorSpace) : new THREE.Color(0, 0, 0);
}

// Desk with plant, keyboard and mouse. Simple primitives on purpose: the background is blurred to a hint anyway.
function createBackground(deskY, deckBox, shadowTex, environment, size, renderer) {
    const bg = new THREE.Scene();
    bg.background = new THREE.Color(0x3a3a41);   // lighter than the page, so the black monitor stands out
    bg.environment = environment;
    bg.environmentIntensity = 0.35;
    bg.fog = new THREE.Fog(bg.background, size * 6.5, size * 15);   // starts beyond the furthest zoom, so the desk under the deck stays clear
    const sun = new THREE.DirectionalLight(0xfff1e0, 1.6);
    sun.position.set(-3, 6, 2);
    bg.add(sun, new THREE.HemisphereLight(0xdfe6ff, 0x3a2c20, 0.8));
    const mat = (color, roughness = 0.7, map = null) => new THREE.MeshStandardMaterial({ color, roughness, metalness: 0, map });

    const deskTex = deskTexture();
    deskTex.repeat.set(12, 12);
    deskTex.anisotropy = renderer.capabilities.getMaxAnisotropy();
    const desk = new THREE.Mesh(new THREE.PlaneGeometry(size * 40, size * 40).rotateX(-Math.PI / 2), mat(0xffffff, 0.85, deskTex));
    desk.position.y = deskY;

    // soft shadow of the floating deck: larger and fainter than a contact shadow
    const deckSize = deckBox.getSize(new THREE.Vector3());
    const shadow = new THREE.Mesh(
        new THREE.PlaneGeometry(deckSize.x * 2.2, deckSize.z * 2.2).rotateX(-Math.PI / 2),
        new THREE.MeshBasicMaterial({ map: shadowTex, color: 0x000000, transparent: true, opacity: 0.6, depthWrite: false }),
    );
    shadow.position.y = deskY + 0.01;

    // Decoration in real millimetres, then scaled down so it does not dwarf the ~9 x 8 cm deck.
    // Desk layout from the user's side (+z): monitor + plant behind the deck, keyboard + mouse in front of it.
    // The steep start view shows only monitor and plant; keyboard and mouse appear when the model is turned.
    const decor = new THREE.Group();
    decor.scale.setScalar(DECOR_SCALE);
    decor.position.y = deskY;

    // monitor (switched off): base, neck, black screen
    const monitor = new THREE.Group();
    const standMat = mat(0x5a5a60, 0.4);
    const base = new THREE.Mesh(new THREE.BoxGeometry(220 * MM, 8 * MM, 160 * MM), standMat);
    base.position.y = 4 * MM;
    const neck = new THREE.Mesh(new THREE.BoxGeometry(40 * MM, 170 * MM, 20 * MM), standMat);
    neck.position.set(0, 90 * MM, -40 * MM);
    const screen = new THREE.Mesh(new THREE.BoxGeometry(600 * MM, 350 * MM, 18 * MM), mat(0x050506, 0.25));
    screen.position.set(0, 290 * MM, -20 * MM);
    monitor.add(base, neck, screen);
    monitor.position.set(-40 * MM, 0, -400 * MM);

    // plant next to the monitor: pot, soil and a fan of stretched leaves
    const plant = new THREE.Group();
    const pot = new THREE.Mesh(new THREE.CylinderGeometry(60 * MM, 45 * MM, 120 * MM, 32), mat(0x6b5548, 0.7));
    pot.position.y = 60 * MM;
    const soil = new THREE.Mesh(new THREE.CircleGeometry(56 * MM, 32).rotateX(-Math.PI / 2), mat(0x2a1e16, 0.95));
    soil.position.y = 115 * MM;
    plant.add(pot, soil);
    const leafMat = mat(0x3b6b35, 0.55);
    for (let i = 0; i < 11; i++) {
        const leaf = new THREE.Mesh(new THREE.SphereGeometry(1, 16, 12), leafMat);
        leaf.scale.set(22 * MM, 110 * MM, 7 * MM);
        leaf.position.y = 110 * MM;
        leaf.geometry.translate(0, 0.9, 0);   // pivot at the leaf base
        leaf.rotation.set(0.25 + (i % 3) * 0.2, (i / 11) * Math.PI * 2, 0, "YXZ");
        plant.add(leaf);
    }
    plant.position.set(380 * MM, 0, -380 * MM);

    // keyboard and mouse in front of the deck
    const keyboard = new THREE.Mesh(new THREE.BoxGeometry(440 * MM, 25 * MM, 135 * MM), [
        mat(0x3a3a3f), mat(0x3a3a3f), mat(0xffffff, 0.6, keyboardTexture()), mat(0x3a3a3f), mat(0x3a3a3f), mat(0x3a3a3f),
    ]);
    keyboard.position.set(-40 * MM, 12.5 * MM, 280 * MM);
    keyboard.rotation.y = 0.04;
    const mouse = new THREE.Mesh(new THREE.SphereGeometry(1, 32, 16), mat(0x2b2b30, 0.35));
    mouse.scale.set(32 * MM, 20 * MM, 60 * MM);
    mouse.position.set(330 * MM, 0, 290 * MM);
    mouse.rotation.y = -0.2;

    decor.add(monitor, plant, keyboard, mouse);
    bg.add(desk, shadow, decor);
    return bg;
}

function keyboardTexture() {
    const c = document.createElement("canvas");
    c.width = 880;
    c.height = 270;
    const g = c.getContext("2d");
    g.fillStyle = "#2c2c31";
    g.fillRect(0, 0, c.width, c.height);
    g.fillStyle = "#55555c";
    for (let row = 0; row < 5; row++) {
        for (let col = 0; col < 15; col++) { g.fillRect(16 + col * 57, 14 + row * 50, 50, 43); }
    }
    const tex = new THREE.CanvasTexture(c);
    tex.colorSpace = THREE.SRGBColorSpace;
    return tex;
}

function deskTexture() {
    const c = document.createElement("canvas");
    c.width = c.height = 512;
    const g = c.getContext("2d");
    g.fillStyle = "#4a3a2c";
    g.fillRect(0, 0, 512, 512);
    for (let i = 0; i < 140; i++) {   // wavy wood grain lines
        const y = Math.random() * 512, amp = 2 + Math.random() * 6, phase = Math.random() * 6;
        g.strokeStyle = `rgba(${Math.random() < 0.5 ? "255, 235, 210" : "20, 12, 6"}, ${0.04 + Math.random() * 0.08})`;
        g.lineWidth = 0.5 + Math.random() * 2;
        g.beginPath();
        for (let x = 0; x <= 512; x += 16) { g.lineTo(x, y + Math.sin(x / 80 + phase) * amp); }
        g.stroke();
    }
    const tex = new THREE.CanvasTexture(c);
    tex.colorSpace = THREE.SRGBColorSpace;
    tex.wrapS = tex.wrapT = THREE.RepeatWrapping;
    return tex;
}

function radialTexture() {
    const c = document.createElement("canvas");
    c.width = c.height = 64;
    const g = c.getContext("2d");
    const grad = g.createRadialGradient(32, 32, 0, 32, 32, 32);
    grad.addColorStop(0, "rgba(255,255,255,1)");
    grad.addColorStop(0.4, "rgba(255,255,255,0.45)");
    grad.addColorStop(1, "rgba(255,255,255,0)");
    g.fillStyle = grad;
    g.fillRect(0, 0, 64, 64);
    const tex = new THREE.CanvasTexture(c);
    tex.colorSpace = THREE.SRGBColorSpace;
    return tex;
}
