// 3D model of the XDeck: click a key (raycast) -> key dips -> onKeyClick(btn). LEDs mirror the device.
import * as THREE from "three";
import { GLTFLoader } from "three/addons/loaders/GLTFLoader.js";
import { OrbitControls } from "three/addons/controls/OrbitControls.js";
import { RoomEnvironment } from "three/addons/environments/RoomEnvironment.js";
import { EffectComposer } from "three/addons/postprocessing/EffectComposer.js";
import { RenderPass } from "three/addons/postprocessing/RenderPass.js";
import { UnrealBloomPass } from "three/addons/postprocessing/UnrealBloomPass.js";
import { OutputPass } from "three/addons/postprocessing/OutputPass.js";

const KEY_TRAVEL = 0.1;    // model units; the model is in mm * 0.034, so ~3 mm
const CLICK_MS = 80;       // down, then the same back up
const LED_FADE_MS = 125;   // same linear fade as the firmware (updateLeds)
const BUTTON_LEDS = [0, 1, 2, 3, 11, 10, 9, 8];   // firmware BUTTON_LEDS: 0-3 above row 1, 8-11 below row 2 (reversed)
const BG_LEDS = [4, 5, 6, 7];                     // background row between the key rows
const GLOW_HDR = 2;        // glow brighter than white, so only the LEDs pass the bloom threshold

export async function createDeckScene(canvas, { glb, onKeyClick }) {
    const renderer = new THREE.WebGLRenderer({ canvas, antialias: true });
    renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
    renderer.toneMapping = THREE.ACESFilmicToneMapping;

    const scene = new THREE.Scene();
    scene.background = new THREE.Color(0x0c0c0e);   // = --bg in general.css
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
    const switches = [];
    let caseTop = null;
    model.traverse((o) => {
        const m = /^Switch[ _](\d)$/.exec(o.name);
        if (m) { switches.push({ btn: +m[1], node: o, pos: o.getWorldPosition(new THREE.Vector3()) }); }
        if (o.isMesh && /^Stream[ _]Deck[ _]Case[ _]Oben/.test(o.name)) { caseTop = o; }
    });
    // The GLB materials are placeholders (plain white, metallic): dark plastic case and light keycaps, so the LEDs carry the colour.
    const plastic = new THREE.MeshStandardMaterial({ color: 0x1c1c20, roughness: 0.55, metalness: 0 });
    const keycapMat = new THREE.MeshStandardMaterial({ color: 0xb4b4ba, roughness: 0.45, metalness: 0 });
    model.traverse((o) => {
        if (o.isMesh && /^Stream[ _]Deck[ _]Case/.test(o.name)) { o.material = plastic; }
        else if (o.isMesh && o.name.startsWith("Keycap")) { o.material = keycapMat; }
    });
    const keys = {};
    model.traverse((o) => {
        if (!o.isMesh || !o.name.startsWith("Keycap")) { return; }
        const c = new THREE.Box3().setFromObject(o).getCenter(new THREE.Vector3());
        const sw = switches.reduce((a, b) => (Math.hypot(a.pos.x - c.x, a.pos.z - c.z) < Math.hypot(b.pos.x - c.x, b.pos.z - c.z) ? a : b));
        o.userData.btn = sw.btn;
        keys[sw.btn] = { mesh: o, baseY: o.position.y, press: 0, x: c.x, z: c.z, tween: null, switchNode: sw.node };
    });
    // The switch stem (topmost part of each switch) rides along with its keycap, otherwise it pokes through the cap when pressed.
    const top = (m) => new THREE.Box3().setFromObject(m).max.y;
    for (const k of Object.values(keys)) {
        let stem = null;
        k.switchNode.traverse((m) => { if (m.isMesh && (!stem || top(m) > top(stem))) { stem = m; } });
        k.mesh.attach(stem);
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
    BG_LEDS.forEach((led, i) => addLed(led, keys[i + 1].x, row1 + half));

    const camera = new THREE.PerspectiveCamera(35, 1, 0.05, size * 10);
    camera.position.set(0, size * 1.25, size * 0.6);   // steep enough to see the LEDs between the key rows
    const controls = new OrbitControls(camera, canvas);
    Object.assign(controls, {
        enableDamping: true, dampingFactor: 0.1, rotateSpeed: 0.4, zoomSpeed: 0.5, enablePan: false,
        minDistance: size * 0.8, maxDistance: size * 2.2,     // never inside the model, never lost in the distance
        minPolarAngle: 0.05, maxPolarAngle: Math.PI * 0.45,   // never from below the desk
    });

    // The composer renders off-screen, where the canvas' `antialias` does not apply: give its target 4x MSAA explicitly.
    const composer = new EffectComposer(renderer, new THREE.WebGLRenderTarget(1, 1, { samples: 4, type: THREE.HalfFloatType }));
    composer.addPass(new RenderPass(scene, camera));
    const bloom = new UnrealBloomPass(new THREE.Vector2(1, 1), 0.8, 0.5, 0.95);
    composer.addPass(bloom);
    composer.addPass(new OutputPass());

    // Render on demand only: orbit damping, tweens and resizes request frames; an idle model costs nothing.
    const tweens = new Set();
    let frame = 0;
    function requestRender() { if (!frame) { frame = requestAnimationFrame(render); } }
    function render() {
        frame = 0;
        const now = performance.now();
        for (const t of tweens) {
            const k = Math.min(1, (now - t.start) / t.ms);
            t.step(k);
            if (k == 1) { tweens.delete(t); t.done(); }
        }
        if (tweens.size) { requestRender(); }
        controls.update();
        composer.render();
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
        const led = leds[index], from = led.color.clone();
        return tween(led, LED_FADE_MS, (t) => {
            led.color.lerpColors(from, target, t);
            led.glow.material.color.copy(led.color).multiplyScalar(GLOW_HDR);
            led.light.color.copy(led.color);
            led.light.intensity = 0.6 * Math.max(led.color.r, led.color.g, led.color.b);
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
    let down = null;
    canvas.addEventListener("pointerdown", (e) => { down = { x: e.clientX, y: e.clientY, btn: pick(e) }; });
    canvas.addEventListener("pointerup", (e) => {
        // a drag is orbiting, not a click
        if (down && down.btn && Math.hypot(e.clientX - down.x, e.clientY - down.y) < 5 && pick(e) == down.btn) { clickKey(down.btn); }
        down = null;
    });
    canvas.addEventListener("pointermove", (e) => { if (!e.buttons) { canvas.style.cursor = pick(e) ? "pointer" : ""; } });

    new ResizeObserver(() => {
        const w = canvas.clientWidth, h = canvas.clientHeight;
        if (!w || !h) { return; }
        renderer.setSize(w, h, false);
        composer.setSize(w, h);
        camera.aspect = w / h;
        camera.updateProjectionMatrix();
        requestRender();
    }).observe(canvas);

    return {
        clickKey,
        // Mirror of the firmware LED logic: base colour, fade colour while pressed, background on LEDs 4-7.
        setLed: (index, rgb) => fadeLed(index, toColor(rgb)),
        setBackground: (rgb) => BG_LEDS.forEach((i) => fadeLed(i, toColor(rgb))),
        buttonLed: (btn) => BUTTON_LEDS[btn - 1],
        // Live press from the device: the key goes down and stays down while held.
        setKeyDown: (btn, isDown) => moveKey(btn, isDown ? 1 : 0, CLICK_MS),
    };
}

function toColor(rgb) {
    return rgb ? new THREE.Color().setRGB(rgb.r / 255, rgb.g / 255, rgb.b / 255, THREE.SRGBColorSpace) : new THREE.Color(0, 0, 0);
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
