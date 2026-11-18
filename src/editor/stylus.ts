// Lectura del lápiz para tabletas Wacom, incluida la Bamboo.
//
// En macOS el driver suele mandar, junto al evento del lápiz, un clic de ratón
// fantasma. Firefox además entrega a menudo `pressure: 0` en el pointerdown y,
// con drivers viejos, anuncia el lápiz como `pointerType: "mouse"` pero con la
// presión cambiando (un ratón de verdad informa 0.5 fijo).

let lastPenAt = 0;
let lastPressure = 0.55;
let seenPen = false;
let seenVaryingMouse = false;

export function noteTablet(e: PointerEvent) {
  if (e.pointerType === "pen") {
    seenPen = true;
    lastPenAt = performance.now();
    return;
  }
  if (e.pointerType === "mouse" && e.pressure > 0 && Math.abs(e.pressure - 0.5) > 0.04) {
    seenVaryingMouse = true;
    lastPenAt = performance.now();
  }
}

export function tabletActive() {
  return seenPen || seenVaryingMouse;
}

/** Ratón inyectado por el driver justo después (o durante) un evento de lápiz. */
export function isGhostMouse(e: PointerEvent) {
  return seenPen && e.pointerType === "mouse" && performance.now() - lastPenAt < 800;
}

/** Dedo de una Bamboo Pen & Touch mientras el lápiz está cerca o apoyado. */
export function isPalmTouch(e: PointerEvent) {
  return e.pointerType === "touch" && tabletActive() && performance.now() - lastPenAt < 1400;
}

/** Punta de borrador. En Pointer Events es el bit 5 de `buttons` (32). */
export function isEraserTip(e: PointerEvent) {
  return (e.buttons & 32) !== 0;
}

function stylusEvent(e: PointerEvent) {
  if (e.pointerType === "pen") return true;
  return seenVaryingMouse && e.pointerType === "mouse" && e.pressure > 0 && Math.abs(e.pressure - 0.5) > 0.04;
}

/**
 * Presión 0..1 para el grosor del pincel.
 * Devuelve 1 cuando el dispositivo no informa presión (ratón).
 */
export function brushPressure(e: PointerEvent): number {
  if (!stylusEvent(e)) return 1;
  let p = e.pressure;
  if (!(p > 0)) {
    // Firefox en macOS manda presión 0 en el pointerdown aunque la punta apoye.
    if ((e.buttons & 1) !== 0 || isEraserTip(e)) p = lastPressure;
    else return 0;
  }
  p = Math.min(1, Math.max(0, p));
  lastPressure = p;
  // La Bamboo se queda corta en los medios: una curva un poco más blanda.
  return Math.pow(p, 0.72);
}

/** Puntos que el navegador agrupó en este evento. Sin esto la Bamboo (~133 Hz) deja huecos. */
export function coalesced(e: PointerEvent): PointerEvent[] {
  const list = typeof e.getCoalescedEvents === "function" ? e.getCoalescedEvents() : [];
  return list.length ? list : [e];
}
