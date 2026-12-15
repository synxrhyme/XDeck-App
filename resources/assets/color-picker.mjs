// <xd-color>: the app's own LED colour picker (replaces <input type="color">).
// Model for LEDs instead of a 2D field with black in it: colour = hue + white share, brightness = its own slider.
//   rgb = (hue colour mixed with white by `white`) * `bright`   -> red + 50 % white = pink, brightness stays separate.
// Same API as <input type="color">: .value ("#rrggbb"), .disabled, "input" while dragging, "change" when done.

const PRESETS = ["#ff0000", "#ff6a00", "#ffd000", "#00ff40", "#00e5ff", "#0040ff", "#8b5cf6", "#ff3ca0", "#ffffff"];

export function hexToRgb(hex) {
    const n = parseInt(hex.slice(1), 16);
    return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}
export function rgbToHex([r, g, b]) {
    return "#" + [r, g, b].map((v) => Math.round(v).toString(16).padStart(2, "0")).join("");
}
function hueRgb(h) {   // fully saturated colour for hue 0..360
    const f = (n) => { const k = (n + h / 60) % 6; return 255 * (1 - Math.max(0, Math.min(k, 4 - k, 1))); };
    return [f(5), f(3), f(1)];
}
// state {h 0..360, w 0..1 (white share), v 0..1 (brightness)} <-> rgb; this is plain HSV with w = 1 - saturation
export function toRgb({ h, w, v }) {
    return hueRgb(h).map((c) => (c + (255 - c) * w) * v);
}
export function fromRgb([r, g, b]) {
    const max = Math.max(r, g, b), min = Math.min(r, g, b), d = max - min;
    let h = 0;
    if (d) {
        if (max == r) { h = ((g - b) / d) % 6; } else if (max == g) { h = (b - r) / d + 2; } else { h = (r - g) / d + 4; }
        h = (h * 60 + 360) % 360;
    }
    return { h, w: max ? 1 - d / max : 0, v: max / 255 };
}

let labels = ["Hue", "White", "Brightness"];
export function setColorLabels(hue, white, bright) { labels = [hue, white, bright]; }

class XdColor extends HTMLElement {
    #state = { h: 0, w: 0, v: 1 };
    #btn; #pop; #sliders = {}; #hex; #preview;

    connectedCallback() {
        if (this.#btn) { return; }
        this.#btn = document.createElement("button");
        this.#btn.type = "button";
        this.#btn.className = "xd-color-swatch";
        this.#btn.disabled = this.hasAttribute("disabled");
        this.#btn.addEventListener("click", () => (this.#pop.hidden ? this.#open() : this.#close()));
        this.append(this.#btn);

        this.#pop = document.createElement("div");
        this.#pop.className = "xd-color-pop";
        this.#pop.hidden = true;
        this.#pop.innerHTML = `
            <div class="xd-color-head"><span class="xd-color-preview"></span><span class="xd-color-hex"></span></div>
            ${["h", "w", "v"].map((k) => `
                <label class="xd-color-row"><span class="xd-color-label"></span><span class="xd-color-num"></span>
                <input type="range" data-k="${k}" min="0" max="${k == "h" ? 360 : 100}" step="1" /></label>`).join("")}
            <div class="xd-color-presets">${PRESETS.map((c) => `<button type="button" data-c="${c}" style="background:${c}" aria-label="${c}"></button>`).join("")}</div>`;
        this.append(this.#pop);
        this.#preview = this.#pop.querySelector(".xd-color-preview");
        this.#hex = this.#pop.querySelector(".xd-color-hex");
        for (const input of this.#pop.querySelectorAll("input")) {
            this.#sliders[input.dataset.k] = input;
            // The slider's own events must not bubble out: listeners on <xd-color> read e.target.value and would get
            // the slider position ("50") instead of "#rrggbb" (-> NaN colour, black 3D view, firmware "missing color").
            input.addEventListener("input", (e) => {
                e.stopPropagation();
                this.#state[input.dataset.k] = input.dataset.k == "h" ? Number(input.value) : input.value / 100;
                this.#render();
                this.dispatchEvent(new Event("input", { bubbles: true }));
            });
            input.addEventListener("change", (e) => { e.stopPropagation(); this.dispatchEvent(new Event("change", { bubbles: true })); });
        }
        for (const p of this.#pop.querySelectorAll("[data-c]")) {
            p.addEventListener("click", () => {
                this.#state = { ...fromRgb(hexToRgb(p.dataset.c)), v: this.#state.v };   // presets keep the brightness
                this.#render();
                this.dispatchEvent(new Event("input", { bubbles: true }));
                this.dispatchEvent(new Event("change", { bubbles: true }));
            });
        }
        this.#render();
    }

    get value() { return rgbToHex(toRgb(this.#state)); }
    set value(hex) {
        if (hex == this.value) { return; }   // keeps hue/white when the device echoes our own colour at brightness 0
        const s = fromRgb(hexToRgb(hex));
        if (!s.v || s.w == 1) { s.h = this.#state.h; }      // black/white carry no hue: keep the slider where it was
        if (!s.v) { s.w = this.#state.w; }
        this.#state = s;
        this.#render();
    }
    get disabled() { return this.hasAttribute("disabled"); }
    set disabled(on) {
        this.toggleAttribute("disabled", on);
        if (this.#btn) { this.#btn.disabled = on; }
        if (on) { this.#close(); }
    }
    get open() { return this.#pop && !this.#pop.hidden; }

    #render() {
        if (!this.#btn) { return; }
        const { h, w, v } = this.#state;
        const hex = this.value, pure = rgbToHex(hueRgb(h)), full = rgbToHex(toRgb({ h, w, v: 1 }));
        this.#btn.style.setProperty("--c", hex);
        this.#preview.style.background = hex;
        this.#hex.textContent = hex.toUpperCase();
        const s = this.#sliders;
        s.h.value = Math.round(h); s.w.value = Math.round(w * 100); s.v.value = Math.round(v * 100);
        s.w.style.setProperty("--track", `linear-gradient(90deg, ${pure}, #fff)`);
        s.v.style.setProperty("--track", `linear-gradient(90deg, #1b1b1f, ${full})`);
        const rows = this.#pop.querySelectorAll(".xd-color-row");
        [["h", Math.round(h) + "°"], ["w", s.w.value + " %"], ["v", s.v.value + " %"]].forEach(([k, txt], i) => {
            rows[i].querySelector(".xd-color-label").textContent = labels[i];
            rows[i].querySelector(".xd-color-num").textContent = txt;
        });
    }

    #onOutside = (e) => { if (!this.contains(e.target)) { this.#close(); } };
    #onKey = (e) => { if (e.key == "Escape") { e.stopPropagation(); this.#close(); this.#btn.focus(); } };

    #open() {
        this.#render();
        this.#pop.hidden = false;
        // fixed popover next to the swatch, flipped/clamped into the window (the panel clips overflow)
        const r = this.#btn.getBoundingClientRect(), p = this.#pop.getBoundingClientRect(), m = 8;
        const top = r.bottom + m + p.height > innerHeight ? r.top - m - p.height : r.bottom + m;
        this.#pop.style.top = Math.max(m, top) + "px";
        this.#pop.style.left = Math.max(m, Math.min(r.left, innerWidth - p.width - m)) + "px";
        this.#sliders.h.focus();
        document.addEventListener("pointerdown", this.#onOutside, true);
        document.addEventListener("keydown", this.#onKey, true);
    }
    #close() {
        if (!this.open) { return; }
        this.#pop.hidden = true;
        document.removeEventListener("pointerdown", this.#onOutside, true);
        document.removeEventListener("keydown", this.#onKey, true);
    }
}
customElements.define("xd-color", XdColor);

// self-check of the colour maths (runs once on import)
for (const hex of ["#ff0000", "#ff8080", "#123456", "#ffffff", "#000000", "#7f007f"]) {
    console.assert(rgbToHex(toRgb(fromRgb(hexToRgb(hex)))) == hex, "xd-color round trip", hex);
}
console.assert(rgbToHex(toRgb({ h: 0, w: 0.5, v: 1 })) == "#ff8080", "red + 50 % white = pink");
