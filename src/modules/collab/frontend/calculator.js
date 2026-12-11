// calculator.js (Modul "collab", Teilfunktion "calc")
// ---------------------------------------------------
// Calculator with three tabs:
//   Standard   basic arithmetic, %, ±, brackets
//   Extended   √, x², xʸ, ʸ√x, 1/x, n!, |x|, π, e, sin/cos/tan (+ inverse), ln, log, mod, degrees/radians
//   Units      length, area, volume, mass, temperature, speed, time, data, pressure, energy
//
// Expressions are evaluated with an own parser (no eval).
// Keyboard: digits, + - * / ^ ( ) . , %  Enter/= calculates, Backspace, Esc clears.

import { esc } from "/js/app/utils.js";

// =====================================================================
// Expression parser (recursive descent)
//   expr   := term (('+'|'-') term)*
//   term   := factor (('*'|'/'|'mod') factor)*      (also implicit: 2π, 3(4))
//   factor := ('-'|'+') factor | postfix ('^' factor)?   (rechtsassoziativ, -2^2 = -4)
//   postfix:= primary ('!' | '%')*
//   primary:= number | constant | function '(' expr ')' | '(' expr ')'
// =====================================================================
const FUNCS = {
  sqrt: Math.sqrt, cbrt: Math.cbrt, abs: Math.abs, ln: Math.log, log: Math.log10,
  exp: Math.exp, floor: Math.floor, ceil: Math.ceil, round: Math.round,
};
const TRIG = ["sin", "cos", "tan", "asin", "acos", "atan"];

function factorial(n) {
  if (n < 0 || !Number.isInteger(n)) throw new Error("n! only for natural numbers");
  if (n > 170) return Infinity;
  let r = 1;
  for (let i = 2; i <= n; i++) r *= i;
  return r;
}

export function evaluate(src, { deg = true } = {}) {
  const s = String(src).replace(/×/g, "*").replace(/÷/g, "/").replace(/−/g, "-").replace(/,/g, ".")
    .replace(/π/g, "pi").replace(/√/g, "sqrt");
  let i = 0;
  const peek = () => { while (s[i] === " ") i++; return s[i]; };
  const word = () => { peek(); const m = /^[a-z]+/i.exec(s.slice(i)); return m ? m[0].toLowerCase() : ""; };
  const toRad = (x) => (deg ? (x * Math.PI) / 180 : x);
  const fromRad = (x) => (deg ? (x * 180) / Math.PI : x);

  function primary() {
    const c = peek();
    if (c === "(") { i++; const v = expr(); if (peek() !== ")") throw new Error("Bracket missing"); i++; return v; }
    const num = /^(\d+\.?\d*|\.\d+)(e[+-]?\d+)?/i.exec(s.slice(i));
    if (num) { i += num[0].length; return parseFloat(num[0]); }
    const w = word();
    if (!w) throw new Error(c ? `Unexpected character “${c}”` : "Expression incomplete");
    i += w.length;
    if (w === "pi") return Math.PI;
    if (w === "e") return Math.E;
    if (w === "ans") return lastAnswer;
    if (TRIG.includes(w) || FUNCS[w]) {
      if (peek() !== "(") throw new Error(`${w}( expected`);
      i++; const x = expr(); if (peek() !== ")") throw new Error("Bracket missing"); i++;
      switch (w) {
        case "sin": return Math.sin(toRad(x));
        case "cos": return Math.cos(toRad(x));
        case "tan": return Math.tan(toRad(x));
        case "asin": return fromRad(Math.asin(x));
        case "acos": return fromRad(Math.acos(x));
        case "atan": return fromRad(Math.atan(x));
        default: return FUNCS[w](x);
      }
    }
    throw new Error(`Unknown: ${w}`);
  }
  function postfix() {
    let v = primary();
    for (;;) {
      const c = peek();
      if (c === "!") { i++; v = factorial(v); }
      else if (c === "%") { i++; v = v / 100; }
      else return v;
    }
  }
  // The sign binds weaker than ^ :  -2^2 = -(2^2) = -4,  2^-1 = 0.5
  function factor() {
    const c = peek();
    if (c === "-") { i++; return -factor(); }
    if (c === "+") { i++; return factor(); }
    const b = postfix();
    if (peek() === "^") { i++; return Math.pow(b, factor()); }
    return b;
  }
  function term() {
    let v = factor();
    for (;;) {
      const c = peek();
      if (c === "*") { i++; v *= factor(); }
      else if (c === "/") { i++; const d = factor(); v /= d; }
      else if (word() === "mod") { i += 3; const d = factor(); v = ((v % d) + d) % d; }
      else if (c === "(" || (c && /[a-z.\d]/i.test(c) && word() !== "mod")) { v *= factor(); }   // 2π, 3(4)
      else return v;
    }
  }
  function expr() {
    let v = term();
    for (;;) {
      const c = peek();
      if (c === "+") { i++; v += term(); }
      else if (c === "-") { i++; v -= term(); }
      else return v;
    }
  }
  if (!s.trim()) return 0;
  const v = expr();
  if (peek() !== undefined) throw new Error(`Unexpected character “${peek()}”`);
  if (Number.isNaN(v)) throw new Error("Invalid result");
  return v;
}
let lastAnswer = 0;

export function formatNumber(v) {
  if (!Number.isFinite(v)) return v > 0 ? "∞" : v < 0 ? "−∞" : "Error";
  if (Math.abs(v) >= 1e15 || (Math.abs(v) < 1e-9 && v !== 0)) return v.toExponential(10).replace(/\.?0+e/, "e");
  const r = parseFloat(v.toPrecision(14));
  return r.toLocaleString(undefined, { maximumFractionDigits: 12 });
}

// =====================================================================
// Units (factor to the base unit; temperature via functions)
// =====================================================================
const UNITS = {
  "Length": { base: "m", u: { "Millimeter (mm)": 0.001, "Centimeter (cm)": 0.01, "Meter (m)": 1, "Kilometer (km)": 1000,
    "Inch (in)": 0.0254, "Foot (ft)": 0.3048, "Yard (yd)": 0.9144, "Mile (mi)": 1609.344, "Nautical mile (nmi)": 1852 } },
  "Area": { u: { "Square millimeter (mm²)": 1e-6, "Square centimeter (cm²)": 1e-4, "Square meter (m²)": 1, "Are (a)": 100,
    "Hectare (ha)": 1e4, "Square kilometer (km²)": 1e6, "Square foot (ft²)": 0.09290304, "Acre (ac)": 4046.8564224 } },
  "Volume": { u: { "Milliliter (ml)": 1e-3, "Centiliter (cl)": 1e-2, "Liter (l)": 1, "Cubic meter (m³)": 1000,
    "Teaspoon (tsp)": 0.005, "Tablespoon (tbsp)": 0.015, "Cup (US cup)": 0.2365882365, "Gallon (US gal)": 3.785411784, "Gallon (UK gal)": 4.54609 } },
  "Mass": { u: { "Milligram (mg)": 1e-6, "Gram (g)": 1e-3, "Kilogram (kg)": 1, "Tonne (t)": 1000,
    "Ounce (oz)": 0.028349523125, "Pound (lb)": 0.45359237, "Stone (st)": 6.35029318 } },
  "Temperature": { temp: true, u: { "Celsius (°C)": null, "Fahrenheit (°F)": null, "Kelvin (K)": null } },
  "Speed": { u: { "Meter/second (m/s)": 1, "Kilometer/hour (km/h)": 1 / 3.6, "Miles/hour (mph)": 0.44704,
    "Knot (kn)": 0.514444444, "Foot/second (ft/s)": 0.3048 } },
  "Time": { u: { "Millisecond (ms)": 0.001, "Second (s)": 1, "Minute (min)": 60, "Hour (h)": 3600, "Day (d)": 86400,
    "Week": 604800, "Year (365 d)": 31536000 } },
  "Data": { u: { "Bit": 0.125, "Byte (B)": 1, "Kilobyte (KB)": 1e3, "Megabyte (MB)": 1e6, "Gigabyte (GB)": 1e9, "Terabyte (TB)": 1e12,
    "Kibibyte (KiB)": 1024, "Mebibyte (MiB)": 1048576, "Gibibyte (GiB)": 1073741824, "Tebibyte (TiB)": 1099511627776 } },
  "Data rate": { u: { "Bit/s": 1, "Kilobit/s": 1e3, "Megabit/s": 1e6, "Gigabit/s": 1e9, "Byte/s": 8, "Megabyte/s": 8e6 } },
  "Pressure": { u: { "Pascal (Pa)": 1, "Hectopascal (hPa)": 100, "Kilopascal (kPa)": 1000, "Bar": 1e5, "Millibar (mbar)": 100,
    "Atmosphere (atm)": 101325, "psi": 6894.757293168 } },
  "Energy": { u: { "Joule (J)": 1, "Kilojoule (kJ)": 1000, "Calorie (cal)": 4.184, "Kilocalorie (kcal)": 4184,
    "Watt-hour (Wh)": 3600, "Kilowatt-hour (kWh)": 3.6e6 } },
};
function toCelsius(v, u) { return u.startsWith("Fahrenheit") ? (v - 32) * 5 / 9 : u.startsWith("Kelvin") ? v - 273.15 : v; }
function fromCelsius(c, u) { return u.startsWith("Fahrenheit") ? c * 9 / 5 + 32 : u.startsWith("Kelvin") ? c + 273.15 : c; }
export function convert(cat, v, from, to) {
  const c = UNITS[cat];
  if (c.temp) return fromCelsius(toCelsius(v, from), to);
  return (v * c.u[from]) / c.u[to];
}

// =====================================================================
// User interface
// =====================================================================
export function renderCalculator(body) {
  let tab = "std";
  let expr = "";
  let shown = "0";
  let justEvaluated = false;
  let deg = true;
  let inv = false;
  const history = [];

  body.innerHTML = `
    <div class="calc" style="display:flex;flex-direction:column;height:100%;padding:12px;box-sizing:border-box;gap:10px;overflow:auto;font-size:13px">
      <div class="tab-bar" id="cl-tabs">
        <button class="tab-btn active" data-tab="std">Standard</button>
        <button class="tab-btn" data-tab="sci">Extended</button>
        <button class="tab-btn" data-tab="unit">Units</button>
      </div>
      <div id="cl-body" style="flex:1;display:flex;flex-direction:column;gap:10px;min-height:0"></div>
    </div>`;
  const $ = (s) => body.querySelector(s);

  body.querySelectorAll("#cl-tabs [data-tab]").forEach((b) => b.addEventListener("click", () => {
    tab = b.dataset.tab;
    body.querySelectorAll("#cl-tabs [data-tab]").forEach((x) => x.classList.toggle("active", x === b));
    draw();
  }));

  // ------------------------------------------------------------ calculator
  const STD = [
    ["C", "clear", "warn"], ["(", "("], [")", ")"], ["÷", "/", "op"],
    ["7", "7"], ["8", "8"], ["9", "9"], ["×", "*", "op"],
    ["4", "4"], ["5", "5"], ["6", "6"], ["−", "-", "op"],
    ["1", "1"], ["2", "2"], ["3", "3"], ["+", "+", "op"],
    ["±", "neg"], ["0", "0"], [",", "."], ["=", "eval", "primary"],
  ];
  const SCI = () => [
    [inv ? "sin⁻¹" : "sin", inv ? "asin(" : "sin("], [inv ? "cos⁻¹" : "cos", inv ? "acos(" : "cos("], [inv ? "tan⁻¹" : "tan", inv ? "atan(" : "tan("], ["INV", "inv", inv ? "on" : ""], [deg ? "DEG" : "RAD", "deg", "on"],
    ["√x", "sqrt("], ["∛x", "cbrt("], ["x²", "^2"], ["xʸ", "^"], ["ʸ√x", "yroot"],
    ["ln", "ln("], ["log", "log("], ["eˣ", "exp("], ["10ˣ", "10^"], ["1/x", "recip"],
    ["π", "π"], ["e", "e"], ["n!", "!"], ["|x|", "abs("], ["mod", " mod "],
    ["%", "%"], ["⌫", "back"], ["Ans", "ans"], ["(", "("], [")", ")"],
  ];

  function updateDisplay(err) {
    const ex = $("#cl-expr"); const out = $("#cl-out");
    if (!ex) return;
    ex.textContent = expr || " ";
    out.textContent = err || shown;
    out.style.color = err ? "var(--danger)" : "";
    // Live preview while typing
    if (!err && !justEvaluated && expr) {
      try { const v = evaluate(expr, { deg }); $("#cl-prev").textContent = "= " + formatNumber(v); }
      catch { $("#cl-prev").textContent = ""; }
    } else $("#cl-prev").textContent = "";
  }

  function press(k) {
    if (k === "clear") { expr = ""; shown = "0"; justEvaluated = false; return updateDisplay(); }
    if (k === "back") { expr = expr.slice(0, -1); justEvaluated = false; return updateDisplay(); }
    if (k === "inv") { inv = !inv; return draw(); }
    if (k === "deg") { deg = !deg; return draw(); }
    if (k === "eval") {
      if (!expr) return;
      try {
        const v = evaluate(expr, { deg });
        history.unshift({ expr, v });
        if (history.length > 30) history.pop();
        lastAnswer = v;
        shown = formatNumber(v);
        expr = String(parseFloat(v.toPrecision(15)));
        justEvaluated = true;
        updateDisplay(); drawHistory();
      } catch (e) { updateDisplay(e.message); }
      return;
    }
    if (k === "neg") { expr = expr ? `-(${expr})` : "-"; justEvaluated = false; return updateDisplay(); }
    if (k === "recip") { expr = expr ? `1/(${expr})` : "1/"; justEvaluated = false; return updateDisplay(); }
    if (k === "yroot") { expr = expr ? `(${expr})^(1/` : "^(1/"; justEvaluated = false; return updateDisplay(); }
    // After "=" a digit starts a new calculation, an operator continues calculating.
    if (justEvaluated && /^[\d.(πe]|^[a-z]/i.test(k) && !/^ mod $/.test(k)) expr = "";
    justEvaluated = false;
    expr += k;
    updateDisplay();
  }

  function keypad(keys, cols) {
    // Standard: large keys (.btn-lg); extended: normal size so everything fits
    const size = tab === "sci" ? "" : " btn-lg";
    return `<div style="display:grid;grid-template-columns:repeat(${cols},1fr);gap:${tab === "sci" ? 5 : 6}px">
      ${keys.map(([label, k, kind]) => {
        const cls = kind === "primary" ? "btn-primary" : kind === "warn" ? "btn btn-warn" : kind === "op" || kind === "on" ? "btn active" : "btn";
        return `<button class="${cls}${size}" data-k="${esc(k)}">${esc(label)}</button>`;
      }).join("")}
    </div>`;
  }

  function drawHistory() {
    const h = $("#cl-hist");
    if (!h) return;
    h.innerHTML = history.length
      ? history.map((x, idx) => `<div data-h="${idx}" style="cursor:pointer;padding:3px 0;text-align:right">
          <span style="color:var(--subtext)">${esc(x.expr)} =</span> <b>${esc(formatNumber(x.v))}</b></div>`).join("")
      : `<div style="color:var(--subtext);text-align:right">No calculations yet</div>`;
    h.querySelectorAll("[data-h]").forEach((el) => el.addEventListener("click", () => {
      const x = history[Number(el.dataset.h)]; expr = String(x.v); justEvaluated = true; shown = formatNumber(x.v); updateDisplay();
    }));
  }

  function drawCalc() {
    $("#cl-body").innerHTML = `
      <div style="border:1px solid var(--border);border-radius:8px;padding:10px 12px;background:var(--panel-2)">
        <div id="cl-expr" style="font-size:13px;color:var(--subtext);text-align:right;min-height:18px;word-break:break-all;font-family:ui-monospace,monospace"></div>
        <div id="cl-out" style="font-size:30px;font-weight:600;text-align:right;overflow:hidden;text-overflow:ellipsis;white-space:nowrap"></div>
        <div id="cl-prev" style="font-size:12px;color:var(--subtext);text-align:right;min-height:16px"></div>
      </div>
      ${tab === "sci" ? keypad(SCI(), 5) : ""}
      ${keypad(STD, 4)}
      <div id="cl-hist" style="flex:1;min-height:40px;overflow:auto;font-size:12px;border-top:1px solid var(--border);padding-top:6px"></div>`;
    $("#cl-body").querySelectorAll("[data-k]").forEach((b) => b.addEventListener("click", () => press(b.dataset.k)));
    updateDisplay(); drawHistory();
  }

  // ------------------------------------------------------------ units
  let ucat = "Length";
  function drawUnits() {
    const names = Object.keys(UNITS[ucat].u);
    $("#cl-body").innerHTML = `
      <div class="form-row"><label>Category</label>
        <select id="cu-cat">${Object.keys(UNITS).map((c) => `<option ${c === ucat ? "selected" : ""}>${esc(c)}</option>`).join("")}</select></div>
      <div class="form-row"><label>Value</label><input type="text" id="cu-val" value="1" inputmode="decimal"></div>
      <div style="display:flex;gap:8px;align-items:flex-end">
        <div class="form-row" style="flex:1;margin:0"><label>From</label>
          <select id="cu-from">${names.map((n, i) => `<option ${i === (names.length > 2 ? 2 : 0) ? "selected" : ""}>${esc(n)}</option>`).join("")}</select></div>
        <button class="btn btn-icon" id="cu-swap" title="Swap">⇄</button>
        <div class="form-row" style="flex:1;margin:0"><label>To</label>
          <select id="cu-to">${names.map((n, i) => `<option ${i === (names.length > 3 ? 3 : 1) ? "selected" : ""}>${esc(n)}</option>`).join("")}</select></div>
      </div>
      <div style="border:1px solid var(--border);border-radius:8px;padding:12px;background:var(--panel-2);text-align:right">
        <div id="cu-res" style="font-size:26px;font-weight:600;word-break:break-all"></div>
        <div id="cu-sub" style="font-size:12px;color:var(--subtext)"></div>
      </div>
      <div id="cu-all" style="flex:1;overflow:auto;font-size:12.5px"></div>`;
    const calc = () => {
      const from = $("#cu-from").value, to = $("#cu-to").value;
      let v;
      try { v = evaluate($("#cu-val").value, { deg }); }
      catch (e) { $("#cu-res").textContent = "–"; $("#cu-sub").textContent = e.message; $("#cu-all").innerHTML = ""; return; }
      const r = convert(ucat, v, from, to);
      $("#cu-res").textContent = formatNumber(r);
      $("#cu-sub").textContent = `${formatNumber(v)} ${from} = ${formatNumber(r)} ${to}`;
      $("#cu-all").innerHTML = names.filter((n) => n !== from).map((n) =>
        `<div style="display:flex;justify-content:space-between;gap:10px;padding:4px 0;border-bottom:1px solid var(--border)">
          <span style="color:var(--subtext)">${esc(n)}</span><b>${esc(formatNumber(convert(ucat, v, from, n)))}</b></div>`).join("");
    };
    $("#cu-cat").addEventListener("change", (e) => { ucat = e.target.value; drawUnits(); });
    ["#cu-val", "#cu-from", "#cu-to"].forEach((s) => $(s).addEventListener("input", calc));
    $("#cu-swap").addEventListener("click", () => { const f = $("#cu-from").value; $("#cu-from").value = $("#cu-to").value; $("#cu-to").value = f; calc(); });
    calc();
  }

  function draw() { if (tab === "unit") drawUnits(); else drawCalc(); }

  // ------------------------------------------------------------ keyboard
  body.tabIndex = 0;
  body.addEventListener("keydown", (e) => {
    if (tab === "unit" || e.target.matches("input, select, textarea")) return;
    const k = e.key;
    if (/^[\d.()+\-*/^%!]$/.test(k)) { press(k); e.preventDefault(); }
    else if (k === ",") { press("."); e.preventDefault(); }
    else if (k === "Enter" || k === "=") { press("eval"); e.preventDefault(); }
    else if (k === "Backspace") { press("back"); e.preventDefault(); }
    else if (k === "Escape" || k === "Delete") { press("clear"); e.preventDefault(); }
  });
  setTimeout(() => body.focus(), 50);
  draw();
}
