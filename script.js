/* =============================================================
   ADD AND PASS ON — script
   -------------------------------------------------------------
   How it works, in short:
   - Every section is a 1200 × 800 canvas (6:4, postcard shape).
   - Everything a player adds (a stroke, some text, an image) is
     saved as an "item" in the `items` list.
   - The canvas is redrawn from that list whenever something
     changes. That makes Undo easy (remove the last item) and lets
     images be moved, resized and rotated after they are placed.
   - Multiplayer: the game lives in Firebase (see db.js). The page
     address says which game: index.html?game=ADD-7K2P
   - "Pass on" compresses the canvas into a small JPEG and saves it
     to the game online. The next person opens the link on their
     own device.
   - When the last section is in, anyone with the link sees the
     reveal, built from the saved images.
   ============================================================= */

// Bring in the database functions from db.js
import { isConfigured, LOCK_MINUTES, createGame, getGame, openTurn, submitSection, watchGame } from './db.js';


/* -------------------------------------------------------------
   1. SETTINGS
   ------------------------------------------------------------- */
const W = 1200;            // section width in pixels
const H = 800;             // section height in pixels (6:4)
const STRIP = 0.15;        // how much of the previous section to show (15%)

// Brush widths and text sizes for S / M / L
const BRUSH_SIZES = { small: 4,  medium: 12, large: 28 };
const TEXT_SIZES  = { small: 32, medium: 56, large: 96 };

// Space for images in one game (in characters of data URL).
// A Firestore document can hold about 1 MB, so all the sections
// together must stay under that. Each section gets an equal share:
// 4 sections → 225,000 each; 20 sections → 45,000 each.
const IMAGE_BUDGET = 900000;

// Fewest and most sections in a chain (the − / + on the set-up screen)
const MIN_SECTIONS = 2;
const MAX_SECTIONS = 20;

// Read the colours and font from style.css, so they only
// need to be changed in one place.
const rootStyle = getComputedStyle(document.documentElement);
const cssVar = (name) => rootStyle.getPropertyValue(name).trim();

// The ink pads in the tray, in this order (colours are set in style.css).
// White also works as correction fluid.
const PALETTE   = ['--ink', '--white', '--red', '--blue', '--yellow', '--green'].map(cssVar);
const INK_NAMES = ['Black', 'White (correction fluid)', 'Airmail red', 'Airmail blue', 'Postal yellow', 'Stamp green'];
const CARD      = cssVar('--card');
const INK       = cssVar('--ink');
const TEXT_FONT = cssVar('--font-type');

// true if the person has asked their computer for less animation
const calm = () => matchMedia('(prefers-reduced-motion: reduce)').matches;


/* -------------------------------------------------------------
   2. STATE — everything the game needs to remember
   ------------------------------------------------------------- */
let gameCode = null;       // e.g. "ADD-7K2P"
let game = null;           // the latest copy of the game from the database
let current = 0;           // which section we're drawing (0 = first)
let finished = [];         // canvases of all sections, for the reveal + download

let items = [];            // what's on the current section

let tool = 'draw';         // 'draw' | 'type' | 'image'
let size = 'medium';       // 'small' | 'medium' | 'large'
let colour = PALETTE[0];   // start with black

let activeStroke = null;   // the stroke being drawn right now
let selected = null;       // the image currently selected for moving
let dragMode = null;       // 'move' | 'resize' | 'rotate' | null
let dragOffset = { x: 0, y: 0 };
let dragAnchor = { x: 0, y: 0 };   // the corner that stays put while resizing

let stopWatching = null;   // turns off live updates on the transit screen
let justPassed = false;    // true right after this person clicks "Pass on"
let sending = false;       // true while the Pass On animation is running

// A random id for this browser, saved so it survives a reload.
// It's how the lock knows whose turn it is.
let playerId = localStorage.getItem('addpass-player');
if (!playerId) {
  playerId = Math.random().toString(36).slice(2) + Date.now().toString(36);
  localStorage.setItem('addpass-player', playerId);
}

// Marks a chain you just created (see 10b)
const createdKey = (code) => 'addpass-created-' + code;

// Remember (on this device) which games you've already added to
const passedKey = (code) => 'addpass-passed-' + code;
const hasPassed = (code) => localStorage.getItem(passedKey(code)) !== null;

// Remember your name, so you don't have to sign every card
const savedName = localStorage.getItem('addpass-name') || '';


/* -------------------------------------------------------------
   3. GRAB ELEMENTS FROM THE PAGE
   ------------------------------------------------------------- */
const $ = (id) => document.getElementById(id);

const startScreen   = $('start-screen');
const setupScreen   = $('setup-screen');
const inviteScreen  = $('invite-screen');
const playScreen    = $('play-screen');
const transitScreen = $('transit-screen');
const revealScreen  = $('reveal-screen');

const tracking    = $('tracking');
const postcard    = $('postcard');
const canvas      = $('draw-canvas');
const ctx         = canvas.getContext('2d');
const canvasWrap  = $('canvas-wrap');
const stripWrap   = $('strip-wrap');
const stripCanvas = $('strip-canvas');
const stripCtx    = stripCanvas.getContext('2d');
const label       = $('section-label');
const passBtn     = $('pass-btn');
const nameInput   = $('name-input');
const toInput     = $('to-input');
const fileInput   = $('file-input');
const corpse      = $('corpse');

nameInput.value = savedName;

// Set the canvases' internal resolution (CSS controls display size)
canvas.width = W;
canvas.height = H;
stripCanvas.width = W;
stripCanvas.height = Math.round(H * STRIP);


/* -------------------------------------------------------------
   4. SCREENS, MESSAGES, TRACKING BAR
   ------------------------------------------------------------- */
// Show one screen and hide the others
function showScreen(screen) {
  [startScreen, setupScreen, inviteScreen, playScreen, transitScreen, revealScreen].forEach((s) => {
    s.hidden = (s !== screen);
  });
  window.scrollTo(0, 0);
}

// Show (or hide, with an empty text) a message box
function showMessage(id, text) {
  $(id).textContent = text;
  $(id).hidden = !text;
}


// The tracking bar, e.g.
// TRACKING NO. ADD-7K2P — SECTION 3/5 — IN TRANSIT — AWAITING NEXT SENDER
const STATUS_WORDS = { 'created': 'CREATED', 'in-transit': 'IN TRANSIT', 'delivered': 'DELIVERED' };

function setTracking(g, note) {
  const parts = ['TRACKING NO. ' + (gameCode || '————')];
  if (g) {
    const n = Math.min(g.sections.length + 1, g.totalSections);
    parts.push(g.status === 'delivered'
      ? `SECTIONS ${g.totalSections}/${g.totalSections}`
      : `SECTION ${n}/${g.totalSections}`);
    parts.push(STATUS_WORDS[g.status]);
  }
  if (note) parts.push(note);
  tracking.textContent = parts.join(' — ');
}

// "14:32"
const clockTime = (ms) => new Date(ms).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
// "DEC 9"
const shortDate = (d) => new Date(d).toLocaleDateString('en-US', { month: 'short', day: 'numeric' }).toUpperCase();

// The link for this game, e.g. https://you.github.io/add-and-pass-on/?game=ADD-7K2P
const shareLink = () => location.origin + location.pathname + '?game=' + gameCode;

// Load an image from a data URL, and wait until it's ready
function loadImage(src) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = reject;
    img.src = src;
  });
}

// Wait a number of milliseconds (used to pace the animations)
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, calm() ? 0 : ms));

// Names and other typed text are put into SVG markup below, so any
// < > & " characters are turned into safe codes first.
const escapeText = (s) => String(s).replace(/[&<>"']/g, (c) =>
  ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));


/* -------------------------------------------------------------
   4b. POSTMARKS + BARCODES
   Little drawings made from text, used on several screens.
   ------------------------------------------------------------- */
// A round postmark: a double circle with words around the top and
// bottom, a name in the middle, and wavy cancellation lines.
// `wavy` = false leaves the lines off (for small spaces).
let postmarkCount = 0;   // each SVG needs its own id for its text path
function postmarkSVG(name, date, wavy = true) {
  const id = 'pm' + (postmarkCount++);
  const who = escapeText(String(name || '').toUpperCase().slice(0, 12));
  const when = escapeText(date ? shortDate(date) : '');
  const width = wavy ? 220 : 100;
  const waves = wavy
    ? [34, 46, 58, 70].map((y) =>
        `<path d="M98 ${y} q12 -7 24 0 t24 0 t24 0 t24 0 t24 0" fill="none" stroke="#000" stroke-width="2.2"/>`).join('')
    : '';
  return `<svg class="postmark" viewBox="0 0 ${width} 100" xmlns="http://www.w3.org/2000/svg" aria-hidden="true">
    <defs><path id="${id}" d="M14 50 a36 36 0 1 1 72 0 a36 36 0 1 1 -72 0"/></defs>
    <circle cx="50" cy="50" r="46" fill="none" stroke="#000" stroke-width="2.4"/>
    <circle cx="50" cy="50" r="34" fill="none" stroke="#000" stroke-width="1.2"/>
    <text font-family="Helvetica Neue, Helvetica, Arial, sans-serif" font-size="8.5" font-weight="700" letter-spacing="1.6">
      <textPath href="#${id}" startOffset="2%">ADD AND PASS ON · ${when} ·</textPath>
    </text>
    <text x="50" y="54" text-anchor="middle" font-family="JMH Typewriter" font-weight="700" font-size="${who.length > 8 ? 9 : 12}">${who}</text>
    ${waves}
  </svg>`;
}

// A barcode made from the chain's code. Each letter becomes nine
// thin or thick bars, worked out from the letter itself, so every
// code has its own pattern. (It's decorative: scanners won't read it.)
function barcodeBars(code) {
  const bars = [];       // [x, width] of each black bar
  let x = 0;
  const add = (w, black) => { if (black) bars.push([x, w]); x += w; };
  add(1, true); add(1, false); add(1, true); add(2, false);   // start guard
  for (const ch of code) {
    const n = ch.charCodeAt(0) * 7 + 11;
    for (let i = 0; i < 9; i++) add((n >> i) & 1 ? 3 : 1, i % 2 === 0);
    add(1, false);
  }
  add(1, true); add(1, false); add(1, true);                  // end guard
  return { bars, total: x };
}
function barcodeSVG(code) {
  const { bars, total } = barcodeBars(code);
  const rects = bars.map(([x, w]) => `<rect x="${x}" y="0" width="${w}" height="40"/>`).join('');
  return `<svg viewBox="0 0 ${total} 40" preserveAspectRatio="none" xmlns="http://www.w3.org/2000/svg">${rects}</svg>`;
}


/* -------------------------------------------------------------
   5. DRAWING THE CANVAS
   ------------------------------------------------------------- */
// Redraw the whole section from the items list.
// showHandles = false is used when saving, so the image
// selection box doesn't end up in the artwork.
function render(showHandles = true) {
  // paper background
  ctx.fillStyle = CARD;
  ctx.fillRect(0, 0, W, H);

  // everything the player added, oldest first
  items.forEach((item) => drawItem(ctx, item));

  // dashed box + handles around the selected image:
  // a square in the bottom-right corner to resize it, and a circle
  // on a short stick above it to rotate it
  if (showHandles && tool === 'image' && selected) {
    const hs = handleSize();
    const { w, h } = selected;
    ctx.save();
    // draw in the image's own turned position
    ctx.translate(selected.x + w / 2, selected.y + h / 2);
    ctx.rotate(selected.angle || 0);
    ctx.strokeStyle = INK;
    ctx.lineWidth = 2;
    ctx.setLineDash([10, 8]);
    ctx.strokeRect(-w / 2, -h / 2, w, h);
    ctx.setLineDash([]);
    ctx.fillStyle = INK;
    ctx.fillRect(w / 2 - hs / 2, h / 2 - hs / 2, hs, hs);          // resize square
    ctx.beginPath();                                                // rotate stick
    ctx.moveTo(0, -h / 2);
    ctx.lineTo(0, -h / 2 - rotateReach());
    ctx.stroke();
    ctx.beginPath();                                                // rotate circle
    ctx.arc(0, -h / 2 - rotateReach(), hs / 2, 0, Math.PI * 2);
    ctx.fillStyle = CARD;
    ctx.fill();
    ctx.stroke();
    ctx.restore();
  }
}

// Draw a single item onto a canvas context
function drawItem(c, item) {
  if (item.type === 'stroke') {
    c.strokeStyle = item.colour;
    c.lineWidth = item.size;
    c.lineCap = 'round';
    c.lineJoin = 'round';
    c.beginPath();
    c.moveTo(item.points[0].x, item.points[0].y);
    item.points.forEach((p) => c.lineTo(p.x, p.y));
    // a single click should still leave a dot
    if (item.points.length === 1) c.lineTo(item.points[0].x + 0.1, item.points[0].y);
    c.stroke();
  }

  if (item.type === 'text') {
    c.fillStyle = item.colour;
    c.font = `${item.size}px ${TEXT_FONT}`;
    c.textBaseline = 'top';
    c.fillText(item.text, item.x, item.y);
  }

  if (item.type === 'image') {
    // turn the canvas around the image's centre, draw it, turn back
    c.save();
    c.translate(item.x + item.w / 2, item.y + item.h / 2);
    c.rotate(item.angle || 0);
    c.drawImage(item.img, -item.w / 2, -item.h / 2, item.w, item.h);
    c.restore();
  }
}

// How far the postcard is turned, in degrees (from --tilt in style.css)
function cardTilt() {
  return parseFloat(getComputedStyle(postcard).getPropertyValue('--tilt')) || 0;
}

// Convert a mouse/finger position on screen into canvas pixels.
// The card is tilted, so the position is first turned back by the
// same angle around the canvas's centre, then scaled from the size
// it's shown at to its real 1200 × 800.
function toCanvasPoint(e) {
  const r = canvas.getBoundingClientRect();        // the tilted canvas's outer box
  const cx = r.left + r.width / 2;                 // its centre doesn't move when tilted
  const cy = r.top + r.height / 2;
  const a = cardTilt() * Math.PI / 180;
  const dx = e.clientX - cx;
  const dy = e.clientY - cy;
  // undo the rotation
  const ux =  dx * Math.cos(a) + dy * Math.sin(a);
  const uy = -dx * Math.sin(a) + dy * Math.cos(a);
  const shownW = canvas.offsetWidth;               // size on screen, before tilting
  const shownH = canvas.offsetHeight;
  return {
    x: (ux + shownW / 2) * (W / shownW),
    y: (uy + shownH / 2) * (H / shownH),
  };
}

// The resize handle is drawn bigger when the canvas is shown
// small (on a phone), so it's always big enough for a finger:
// at least ~24px on screen.
function handleSize() {
  const shown = canvas.offsetWidth || W;
  return Math.max(24, 24 * W / shown);
}


/* -------------------------------------------------------------
   6. POINTER EVENTS (mouse, trackpad, pen and touch)
   Pointer events work the same for fingers and mice, so touch
   drawing on phones needs no extra code. (style.css sets
   touch-action: none so the page doesn't scroll while drawing.)
   ------------------------------------------------------------- */
canvas.addEventListener('pointerdown', (e) => {
  if (sending) return;
  const p = toCanvasPoint(e);

  if (tool === 'draw') {
    // start a new stroke and add it to the list straight away
    activeStroke = { type: 'stroke', colour, size: BRUSH_SIZES[size], points: [p] };
    items.push(activeStroke);
    canvas.setPointerCapture(e.pointerId); // keep tracking even if pointer leaves canvas
    render();
  }

  else if (tool === 'image') {
    if (selected && isOnRotateHandle(p, selected)) {
      dragMode = 'rotate';
    } else if (selected && isOnHandle(p, selected)) {
      dragMode = 'resize';
      // the top-left corner stays put while resizing; remember where it is
      dragAnchor = toWorld(selected, -selected.w / 2, -selected.h / 2);
    } else {
      selected = imageAt(p);
      if (selected) {
        dragMode = 'move';
        dragOffset = { x: p.x - selected.x, y: p.y - selected.y };
      }
    }
    if (dragMode) canvas.setPointerCapture(e.pointerId);
    render();
  }
});

// The Type tool uses "click" rather than "pointerdown": phones
// only open the keyboard when a text box is focused during a click.
canvas.addEventListener('click', (e) => {
  if (tool === 'type' && !sending) openTextBox(toCanvasPoint(e));
});

canvas.addEventListener('pointermove', (e) => {
  const p = toCanvasPoint(e);

  // with an image selected, the cursor shows what a drag would do
  if (tool === 'image') {
    if (dragMode === 'rotate' || (!dragMode && selected && isOnRotateHandle(p, selected))) {
      canvas.style.cursor = ROTATE_CURSOR;
    } else if (dragMode === 'resize' || (!dragMode && selected && isOnHandle(p, selected))) {
      canvas.style.cursor = 'nwse-resize';
    } else {
      canvas.style.cursor = 'move';
    }
  }

  if (activeStroke) {
    activeStroke.points.push(p);
    render();
  }

  if (dragMode === 'move') {
    selected.x = p.x - dragOffset.x;
    selected.y = p.y - dragOffset.y;
    render();
  }

  if (dragMode === 'resize') {
    // how far the pointer is from the fixed corner, measured along
    // the image's own (turned) edge. Keep the image's proportions.
    const a = selected.angle || 0;
    const along = (p.x - dragAnchor.x) * Math.cos(a) + (p.y - dragAnchor.y) * Math.sin(a);
    selected.w = Math.max(40, along);
    selected.h = selected.w / selected.ratio;
    // put the image back so its top-left corner is still on the anchor
    const cx = dragAnchor.x + (selected.w / 2) * Math.cos(a) - (selected.h / 2) * Math.sin(a);
    const cy = dragAnchor.y + (selected.w / 2) * Math.sin(a) + (selected.h / 2) * Math.cos(a);
    selected.x = cx - selected.w / 2;
    selected.y = cy - selected.h / 2;
    render();
  }

  if (dragMode === 'rotate') {
    // point the top of the image at the pointer
    const cx = selected.x + selected.w / 2;
    const cy = selected.y + selected.h / 2;
    let angle = Math.atan2(p.y - cy, p.x - cx) + Math.PI / 2;
    // snap to straight when it's within 4 degrees of it
    const step = Math.PI / 2;
    const nearest = Math.round(angle / step) * step;
    if (Math.abs(angle - nearest) < 4 * Math.PI / 180) angle = nearest;
    selected.angle = angle;
    render();
  }
});

// Finish whatever was happening when the pointer is released
function endPointer() {
  activeStroke = null;
  dragMode = null;
}
canvas.addEventListener('pointerup', endPointer);
canvas.addEventListener('pointercancel', endPointer);

// A point on the canvas, as seen from an image: measured from the
// image's centre, along its own (possibly turned) edges
function toLocal(p, img) {
  const a = img.angle || 0;
  const dx = p.x - (img.x + img.w / 2);
  const dy = p.y - (img.y + img.h / 2);
  return {
    x:  dx * Math.cos(a) + dy * Math.sin(a),
    y: -dx * Math.sin(a) + dy * Math.cos(a),
  };
}
// The opposite: a point measured from the image's centre → canvas
function toWorld(img, lx, ly) {
  const a = img.angle || 0;
  return {
    x: img.x + img.w / 2 + lx * Math.cos(a) - ly * Math.sin(a),
    y: img.y + img.h / 2 + lx * Math.sin(a) + ly * Math.cos(a),
  };
}

// A curved-arrow cursor for rotating. Browsers don't have one built
// in, so it's a tiny SVG drawing (white outline so it shows on black).
// "12 12" is the cursor's hot spot (its centre); "grab" is the backup.
const ROTATE_CURSOR = `url("data:image/svg+xml,${encodeURIComponent(
  '<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24">' +
  '<g fill="none" stroke-linecap="round" stroke-linejoin="round">' +
  '<path d="M19 12a7 7 0 1 1-2.05-4.95M19 4v4h-4" stroke="#fff" stroke-width="4"/>' +
  '<path d="M19 12a7 7 0 1 1-2.05-4.95M19 4v4h-4" stroke="#000" stroke-width="2"/>' +
  '</g></svg>')}") 12 12, grab`;

// Find the top-most image under a point (newest is on top)
function imageAt(p) {
  for (let i = items.length - 1; i >= 0; i--) {
    const it = items[i];
    if (it.type !== 'image') continue;
    const l = toLocal(p, it);
    if (Math.abs(l.x) <= it.w / 2 && Math.abs(l.y) <= it.h / 2) return it;
  }
  return null;
}

// Is the point on the bottom-right resize handle?
function isOnHandle(p, img) {
  const reach = handleSize();
  const l = toLocal(p, img);
  return Math.abs(l.x - img.w / 2) < reach &&
         Math.abs(l.y - img.h / 2) < reach;
}

// How far above the image the rotate circle sits
function rotateReach() {
  return handleSize() * 2;
}

// Is the point on the rotate circle above the image?
function isOnRotateHandle(p, img) {
  const reach = handleSize();
  const l = toLocal(p, img);
  return Math.abs(l.x) < reach &&
         Math.abs(l.y - (-img.h / 2 - rotateReach())) < reach;
}


/* -------------------------------------------------------------
   7. TYPE TOOL
   Click the canvas: a small text box appears there.
   Enter (or clicking away) places the text. Escape cancels.
   (The text box sits inside the tilted card, so it tilts with it
   and lines up with where the text will be drawn.)
   ------------------------------------------------------------- */
function openTextBox(p) {
  // how much smaller the canvas is shown on screen than its real size
  const scale = canvas.offsetWidth / W;

  const input = document.createElement('input');
  input.type = 'text';
  input.className = 'text-input';
  input.setAttribute('aria-label', 'Type on the card');
  input.style.left = (p.x * scale) + 'px';
  input.style.top = (p.y * scale) + 'px';
  input.style.fontSize = (TEXT_SIZES[size] * scale) + 'px';
  input.style.color = colour;
  canvasWrap.appendChild(input);
  input.focus();

  let done = false; // makes sure we only place the text once
  const textSize = TEXT_SIZES[size];
  const textColour = colour;

  function commit() {
    if (done) return;
    done = true;
    if (input.value.trim() !== '') {
      items.push({ type: 'text', text: input.value, x: p.x, y: p.y, size: textSize, colour: textColour });
      render();
    }
    input.remove();
  }

  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') commit();
    if (e.key === 'Escape') { input.value = ''; commit(); }
  });
  input.addEventListener('blur', commit);
}


/* -------------------------------------------------------------
   8. IMAGE UPLOAD ("Paste")
   ------------------------------------------------------------- */
fileInput.addEventListener('change', () => {
  const file = fileInput.files[0];
  if (!file) return;

  const img = new Image();
  img.onload = () => {
    // fit the image to about 40% of the card's width, centred
    const ratio = img.width / img.height;
    let w = W * 0.4;
    let h = w / ratio;
    if (h > H * 0.6) { h = H * 0.6; w = h * ratio; }

    const item = { type: 'image', img, ratio, w, h, x: (W - w) / 2, y: (H - h) / 2, angle: 0 };
    items.push(item);
    selected = item;
    // switch to "image mode" so it can be dragged and resized straight
    // away. (There's no button for this mode: picking the pen or T
    // ends it, and then the image stays where it is.)
    setTool('image');
  };
  img.src = URL.createObjectURL(file); // a temporary local link to the file

  fileInput.value = ''; // lets you upload the same file again
});


/* -------------------------------------------------------------
   9. THE TOOL TRAY
   ------------------------------------------------------------- */
function setTool(name) {
  tool = name;
  // with the Type tool, the size buttons show Ts instead of dots
  document.querySelector('.toolbar').classList.toggle('is-typing', name === 'type');
  document.querySelectorAll('.tool-btn').forEach((b) => {
    b.classList.toggle('is-active', b.dataset.tool === name);
  });
  // a different cursor for moving images
  canvas.style.cursor = (name === 'image') ? 'move' : (name === 'type') ? 'text' : 'crosshair';
  render();
}

document.querySelectorAll('.tool-btn').forEach((btn) => {
  btn.addEventListener('click', () => setTool(btn.dataset.tool));
});

document.querySelectorAll('.size-btn').forEach((btn) => {
  btn.addEventListener('click', () => {
    size = btn.dataset.size;
    document.querySelectorAll('.size-btn').forEach((b) => b.classList.toggle('is-active', b === btn));
  });
});

// Build one ink pad per palette colour: a little tin (the button)
// with the colour inside it (the <i>)
const colourGroup = $('colour-group');
PALETTE.forEach((c, i) => {
  const pad = document.createElement('button');
  pad.className = 'swatch' + (i === 0 ? ' is-active' : '');
  if (c.toUpperCase() === '#FFFFFF') pad.classList.add('is-white');   // needs an edge to be visible
  pad.setAttribute('aria-label', INK_NAMES[i] + ' ink');
  pad.title = INK_NAMES[i];
  const inkInside = document.createElement('i');
  inkInside.style.setProperty('--c', c);
  pad.appendChild(inkInside);
  pad.addEventListener('click', () => {
    colour = c;
    colourGroup.querySelectorAll('.swatch').forEach((s) => s.classList.toggle('is-active', s === pad));
  });
  colourGroup.appendChild(pad);
});

$('undo-btn').addEventListener('click', () => {
  const removed = items.pop();
  if (removed === selected) selected = null;
  render();
});

$('clear-btn').addEventListener('click', () => {
  items = [];
  selected = null;
  render();
});


/* -------------------------------------------------------------
   10. GAME FLOW (multiplayer)
   page opens → no ?game= in the address → start screen
              → ?game=CODE → open the game:
                   your turn      → draw a section
                   someone else's → "still in transit"
                   finished       → reveal
   ------------------------------------------------------------- */

// --- 10a. When the page loads ---------------------------------
async function boot() {
  setTracking(null, 'NOT YET POSTED');

  if (!isConfigured) {
    showScreen(startScreen);
    // only shown in the browser's developer console, not on the page
    console.warn('Firebase isn’t set up yet: paste your config into db.js.');
    return;
  }

  const code = new URLSearchParams(location.search).get('game');
  if (!code) {
    showScreen(startScreen);
    return;
  }
  openGame(code.toUpperCase());
}

async function openGame(code) {
  gameCode = code;
  setTracking(null, 'LOOKING UP…');

  try {
    // Just look at the game first: nothing gets locked yet
    const g = await getGame(code);
    const lockedByMe    = g && g.lockedBy === playerId && g.lockedUntil > Date.now();
    const lockedByOther = g && g.lockedBy !== '' && g.lockedBy !== playerId && g.lockedUntil > Date.now();

    if (!g) {
      gameCode = null;
      setTracking(null, 'NOT FOUND');
      showScreen(startScreen);
      showMessage('start-message', `Return to sender\nNo chain found with the code ${code}`);
    }
    else if (g.status === 'delivered') showReveal(g);      // finished: show it
    else if (hasPassed(code))          showTransit(g);     // you already added a section
    else if (lockedByMe)               startSection(g);    // your turn (e.g. you reloaded)
    else if (lockedByOther)            showTransit(g);     // someone else is drawing
    else if (sessionStorage.getItem(createdKey(code))) {
      // you just created this chain: go straight to section 1
      sessionStorage.removeItem(createdKey(code));
      takeTurn();
    }
    else showInvite(g);                                    // free: invite them in
  } catch (err) {
    console.error(err);
    showScreen(startScreen);
    showMessage('start-message', 'Couldn’t reach the post office. Check your connection and reload');
  }
}

// --- 10b. Start screen buttons --------------------------------
// "Start a new chain" → the set-up screen
$('new-btn').addEventListener('click', () => {
  if (!isConfigured) return;
  setCount(Number($('count-select').value));
  showScreen(setupScreen);
});

// "Back" → the start screen
$('back-btn').addEventListener('click', () => showScreen(startScreen));

// The − / + stepper: changes the number and draws one stamp per section
function setCount(n) {
  n = Math.max(MIN_SECTIONS, Math.min(MAX_SECTIONS, n));
  $('count-select').value = n;
  $('count-output').textContent = n;
  $('count-minus').disabled = (n === MIN_SECTIONS);
  $('count-plus').disabled = (n === MAX_SECTIONS);

  const row = $('count-stamps');
  // add or remove stamps so there is exactly one per section
  while (row.children.length < n) {
    const i = row.children.length;
    const s = document.createElement('span');
    s.className = 'mini-stamp';
    s.textContent = i + 1;
    s.style.setProperty('--r', ((i * 37) % 9 - 4) + 'deg');   // each one a little crooked
    row.appendChild(s);
  }
  while (row.children.length > n) row.lastElementChild.remove();
}
$('count-minus').addEventListener('click', () => setCount(Number($('count-select').value) - 1));
$('count-plus').addEventListener('click', () => setCount(Number($('count-select').value) + 1));
setCount(2);   // the number shown when the page opens

// "Start" on the set-up screen → create the game
$('create-btn').addEventListener('click', async () => {
  const count = Number($('count-select').value);
  $('create-btn').disabled = true;
  try {
    const code = await createGame(count);
    // Remember (for this tab only) that you made it, so you skip the
    // invitation. Then go to the game's address: the page reloads and
    // you get the first turn.
    sessionStorage.setItem(createdKey(code), '1');
    location.search = '?game=' + code;
  } catch (err) {
    console.error(err);
    showMessage('setup-message', 'Couldn’t reach the post office. Check your connection and try again');
    $('create-btn').disabled = false;
  }
});

function joinWithCode() {
  let value = $('join-input').value.trim().toUpperCase();
  if (!value) return;
  // accept a pasted link too: take whatever comes after "game="
  if (value.includes('GAME=')) value = value.split('GAME=')[1];
  value = value.replace(/[^A-Z0-9]/g, '');        // remove spaces, dashes…
  if (value.startsWith('ADD')) value = value.slice(3);
  location.search = '?game=ADD-' + value;
}
$('join-btn').addEventListener('click', joinWithCode);
$('join-input').addEventListener('keydown', (e) => { if (e.key === 'Enter') joinWithCode(); });

// --- 10b2. Invitation: a sealed envelope ----------------------
// Nothing is locked until they open it.
function showInvite(g) {
  game = g;
  const n = g.sections.length + 1;
  const last = g.sections[g.sections.length - 1];      // who sent it (none on section 1)

  $('invite-from').textContent = last ? last.name : 'The chain';
  $('invite-to').textContent = (last && last.to) ? last.to : 'You';
  $('invite-stamp-num').textContent = `${n}/${g.totalSections}`;

  // the round postmark: the last sender's, or an empty circle if nobody has sent it yet
  $('invite-postmarks').innerHTML = last
    ? postmarkSVG(last.name, last.date, false)
    : '<span class="env-circle"></span>';

  setTracking(g, 'AWAITING NEXT SENDER');
  $('envelope-btn').classList.remove('is-open');
  showScreen(inviteScreen);
}

// Click the envelope to open it, then take the turn
let opening = false;
async function openEnvelope() {
  if (opening) return;
  opening = true;
  $('envelope-btn').classList.add('is-open');   // flap opens, card slides up (style.css)
  await wait(1150);
  await takeTurn();
  opening = false;
}
$('envelope-btn').addEventListener('click', openEnvelope);

// Try to lock the section for this person
async function takeTurn() {
  try {
    const { outcome, game: g } = await openTurn(gameCode, playerId, true);
    if (outcome === 'turn')           startSection(g);
    else if (outcome === 'delivered') showReveal(g);
    else                              showTransit(g);   // someone got there first
  } catch (err) {
    console.error(err);
    showMessage('start-message', 'Couldn’t reach the post office. Check your connection and reload');
    showScreen(startScreen);
  }
}

// --- 10c. Your turn: get a blank section ready -----------------
async function startSection(g) {
  game = g;
  current = g.sections.length;
  items = [];
  selected = null;
  setTool('draw');
  label.textContent = `${current + 1}/${g.totalSections}`;
  $('postmark-slot').innerHTML = '';                 // a fresh, uncancelled stamp
  postcard.getAnimations().forEach((a) => a.cancel());
  toInput.value = '';
  setTracking(g, 'IN YOUR HANDS UNTIL ' + clockTime(g.lockedUntil));

  if (current === 0) {
    stripWrap.hidden = true;
  } else {
    // copy the bottom 15% of the previous section into the strip canvas
    const prev = await loadImage(g.sections[current - 1].image);
    const srcH = prev.naturalHeight * STRIP;   // saved image may be smaller than 1200 × 800
    stripCtx.drawImage(prev,
      0, prev.naturalHeight - srcH, prev.naturalWidth, srcH,   // from: bottom strip of the image
      0, 0, stripCanvas.width, stripCanvas.height);            // to: the whole strip canvas
    stripWrap.hidden = false;
  }

  showScreen(playScreen);
}

// --- 10d. Pass on: stamp it, send it ------------------------------
passBtn.addEventListener('click', async () => {
  if (sending) return;

  // place any text that's still being typed
  if (document.activeElement && document.activeElement.classList.contains('text-input')) {
    document.activeElement.blur();
  }

  // the FROM line is needed before passing on
  const name = nameInput.value.trim();
  const to = toInput.value.trim();
  if (!name) {
    nameInput.classList.add('needs-name');
    nameInput.focus();
    showMessage('play-message', 'Postage due: sign the FROM line before sending');
    return;
  }
  nameInput.classList.remove('needs-name');
  showMessage('play-message', '');
  localStorage.setItem('addpass-name', name);

  render(false);                     // redraw without selection handles
  passBtn.disabled = true;           // greyed out while posting (see style.css)
  sending = true;

  // Save it online AND play the animation at the same time;
  // move on once both are done.
  const image = compressCanvas(canvas, IMAGE_BUDGET / game.totalSections);
  const posting = postSection(image, name, to);
  const ritual = sendRitual(name, to);

  try {
    const [g] = await Promise.all([posting, ritual]);
    localStorage.setItem(passedKey(gameCode), String(current + 1));
    justPassed = true;
    if (g.status === 'delivered') showReveal(g);
    else showTransit(g);
  } catch (err) {
    console.error(err);
    await ritual.catch(() => {});
    showMessage('play-message', err.message === 'LOST_LOCK'
      ? 'Return to sender\nYour 2 hours ran out and someone else took this card, so it wasn’t sent. Sorry!'
      : 'Couldn’t reach the post office, so it wasn’t sent. Check your connection and try again');
  } finally {
    resetSendLayer();
    passBtn.disabled = false;
    sending = false;
  }
});

// Send the section. If the database won't take the optional TO
// name (older security rules), send it again without it.
async function postSection(image, name, to) {
  try {
    return await submitSection(gameCode, playerId, image, name, to);
  } catch (err) {
    if (to && err.code === 'permission-denied') {
      return submitSection(gameCode, playerId, image, name, '');
    }
    throw err;
  }
}

// The Pass On animation: the postmark lands on the stamp and the
// card jolts, then (once it's saved) we cut straight to the posted page.
// (The fold-and-envelope part was taken out for now. The envelope's
// HTML is still in index.html, unused, in case it comes back.)
async function sendRitual(name, to) {
  const tilt = `rotate(${cardTilt()}deg)`;

  // the postmark lands on the stamp, and the card jolts
  $('postmark-slot').innerHTML = postmarkSVG(name, new Date());
  await wait(220);
  postcard.animate([
    { transform: tilt },
    { transform: tilt + ' translate(3px, 2px)' },
    { transform: tilt + ' translate(-2px, 0)' },
    { transform: tilt },
  ], { duration: calm() ? 1 : 180 });
  await wait(900);                   // a moment to see the postmark
}

// Put the card and the envelope back the way they were
function resetSendLayer() {
  $('send-layer').hidden = true;
  $('send-envelope').getAnimations().forEach((a) => a.cancel());
  postcard.getAnimations().forEach((a) => a.cancel());
}

// Shrink the canvas into a small JPEG data URL (text that IS the
// image), so it fits in the database. Tries good quality first,
// then smaller/rougher versions until it's under `maxSize`.
function compressCanvas(source, maxSize) {
  // [width in pixels, JPEG quality from 0 to 1] — tried in this order
  const attempts = [[1200, 0.7], [1200, 0.5], [900, 0.5], [600, 0.5], [600, 0.3], [450, 0.3], [300, 0.3]];
  let dataUrl = '';
  for (const [width, quality] of attempts) {
    const small = document.createElement('canvas');
    small.width = width;
    small.height = Math.round(width * H / W);
    small.getContext('2d').drawImage(source, 0, 0, small.width, small.height);
    dataUrl = small.toDataURL('image/jpeg', quality);
    if (dataUrl.length <= maxSize) break;
  }
  return dataUrl;
}

// --- 10e. In transit: the shipping label ----------------------
function showTransit(g) {
  $('share-code').textContent = gameCode;
  $('barcode').innerHTML = barcodeSVG(gameCode);
  updateTransit(g);
  showScreen(transitScreen);

  // Listen for changes: the text updates by itself, and when the
  // last section arrives the reveal opens automatically.
  if (stopWatching) stopWatching();
  stopWatching = watchGame(gameCode, (latest) => {
    if (latest.status === 'delivered') {
      stopWatching();
      showReveal(latest);
    } else {
      updateTransit(latest);
    }
  });
}

// Pick the right words for the transit screen
function updateTransit(g) {
  game = g;
  const n = Math.min(g.sections.length + 1, g.totalSections);
  const busy = g.lockedBy !== '' && g.lockedUntil > Date.now();
  const last = g.sections[g.sections.length - 1];
  const nextName = (last && last.to) ? last.to : 'the next person';
  let message;

  if (justPassed) {
    message = `Posted. Send ${nextName} this code or link`;
  } else if (hasPassed(gameCode)) {
    message = busy
      ? `Someone is working on section ${n} right now.`
      : `Section ${n} of ${g.totalSections} is waiting for ${nextName}.\nSend them this code or link`;   // \n = new line
  } else if (busy) {
    message = `Someone is adding section ${n} right now. Check back after ${clockTime(g.lockedUntil)}, or wait here: this page updates by itself.`;
  } else {
    message = `Section ${n} is free now. Reload this page to take it.`;
  }

  // just passed on → the PASSED ON stamp; otherwise → the IN TRANSIT stamp
  // (%20 is how a space is written in a file name in a web address)
  const stampImg = $('transit-stamp-img');
  stampImg.src = justPassed ? 'PASSED%20ON.png' : 'IN%20TRANSIT.png';
  stampImg.alt = justPassed ? 'Passed on' : 'In transit';
  $('transit-message').textContent = message;
  renderLog(g, busy);
  setTracking(g, busy ? 'WITH A SENDER' : 'AWAITING NEXT SENDER');
}

// The tracking history: one line per section.
// Done (filled dot) → next (open dot) → not reached yet (faint)
function renderLog(g, busy) {
  const log = $('tracking-log');
  log.innerHTML = '';
  for (let i = 0; i < g.totalSections; i++) {
    const s = g.sections[i];
    const li = document.createElement('li');
    const step = document.createElement('span');
    const who = document.createElement('span');
    const when = document.createElement('span');
    step.className = 'log-step';
    who.className = 'log-who';
    when.className = 'log-when';
    step.textContent = `Section ${i + 1}`;

    if (s) {
      who.textContent = 'Posted by ' + s.name + (s.to ? ' → to ' + s.to : '');
      when.textContent = s.date ? `${shortDate(s.date)} · ${clockTime(s.date)}` : '';
    } else if (i === g.sections.length) {
      li.className = 'is-next';
      who.textContent = busy ? 'With a sender now' : 'Awaiting next sender';
    } else {
      li.className = 'is-later';
      who.textContent = '—';
    }
    li.append(step, who, when);
    log.appendChild(li);
  }
}

// Copy + share buttons
// Copy some text, then show "Copied" on the button for 2 seconds
async function copyText(button, text, label) {
  try {
    await navigator.clipboard.writeText(text);
    button.textContent = 'Copied';
  } catch {
    button.textContent = 'Couldn’t copy';   // e.g. an old browser
  }
  setTimeout(() => { button.textContent = label; }, 2000);
}
$('copy-code-btn').addEventListener('click', () => copyText($('copy-code-btn'), gameCode, 'Copy code'));
$('copy-btn').addEventListener('click', () => copyText($('copy-btn'), shareLink(), 'Copy link'));

// --- 10f. Delivered: stack all the sections and unfold them ---
async function showReveal(g) {
  game = g;
  setTracking(g, 'ALL SECTIONS RECEIVED');

  // turn each saved image back into a full-size canvas
  finished = await Promise.all(g.sections.map(async (s) => {
    const img = await loadImage(s.image);
    const c = document.createElement('canvas');
    c.width = W;
    c.height = H;
    c.getContext('2d').drawImage(img, 0, 0, W, H);
    return c;
  }));

  corpse.innerHTML = '';
  finished.forEach((sectionCanvas, i) => {
    const panel = document.createElement('div');
    panel.className = 'panel';

    // label with the contributor's name
    const tag = document.createElement('span');
    tag.className = 'stamp-label';
    tag.textContent = `SECTION ${i + 1}/${g.totalSections} — FROM ${g.sections[i].name.toUpperCase()}`;

    panel.appendChild(tag);
    panel.appendChild(sectionCanvas);

    // Each panel sits in a row with its postmark
    const row = document.createElement('div');
    row.className = 'panel-row';
    row.appendChild(panel);
    // their postmark, pressed over the fold
    row.insertAdjacentHTML('beforeend', postmarkSVG(g.sections[i].name, g.sections[i].date, false));
    corpse.appendChild(row);
  });

  showScreen(revealScreen);

  // The card unfolds: it starts short, with its bottom line just under
  // the top, and grows taller, showing the sections as the line passes.
  const card = document.querySelector('.reveal-card');
  card.getAnimations().forEach((a) => a.cancel());   // start fresh if shown again
  const fullHeight = card.offsetHeight;              // how tall it ends up
  const startHeight = fullHeight - corpse.offsetHeight + 32;  // just the border and padding
  card.style.overflow = 'hidden';                    // hide what's still below the line
  card.animate([
    // the bottom margin fills the gap, so the card takes up the same
    // space the whole time: its top stays put and it only grows down
    { height: startHeight + 'px', marginBottom: (fullHeight - startHeight) + 'px' },
    { height: fullHeight + 'px',  marginBottom: '0px' },
  ], {
    duration: calm() ? 1 : finished.length * 700,   // 0.7 seconds per section
    delay: calm() ? 0 : 2000,                        // stays a small rectangle for 2 seconds first
    fill: 'backwards',                               // (short during the wait, too)
    easing: 'linear',
  }).finished.then(() => { card.style.overflow = ''; }).catch(() => {});
}


/* -------------------------------------------------------------
   11. DOWNLOAD + PLAY AGAIN
   ------------------------------------------------------------- */
$('download-btn').addEventListener('click', () => {
  // one tall canvas: all sections stacked top to bottom, then a
  // shipping label at the bottom with the code, a barcode and
  // everyone who sent it
  const LABEL = 260;
  const out = document.createElement('canvas');
  out.width = W;
  out.height = H * finished.length + LABEL;
  const o = out.getContext('2d');
  o.fillStyle = CARD;
  o.fillRect(0, 0, out.width, out.height);

  finished.forEach((c, i) => o.drawImage(c, 0, i * H));

  // dashed perforation lines between sections
  o.strokeStyle = INK;
  o.lineWidth = 3;
  o.setLineDash([18, 12]);
  for (let i = 1; i <= finished.length; i++) {
    o.beginPath();
    o.moveTo(0, i * H);
    o.lineTo(W, i * H);
    o.stroke();
  }
  o.setLineDash([]);

  // the label
  const top = H * finished.length;
  o.fillStyle = INK;
  o.font = 'bold 22px Helvetica, Arial, sans-serif';
  o.fillText('ADD AND PASS ON · DELIVERED', 60, top + 60);
  o.font = `bold 72px ${TEXT_FONT}`;
  o.fillText(gameCode || '', 60, top + 140);
  o.font = `28px ${TEXT_FONT}`;
  const senders = (game ? game.sections : []).map((s) => s.name).join(' → ');
  o.fillText(senders.slice(0, 70), 60, top + 200);
  // barcode on the right
  const { bars, total } = barcodeBars(gameCode || '');
  const bw = 440 / total;
  bars.forEach(([x, w]) => o.fillRect(W - 500 + x * bw, top + 70, w * bw, 120));

  // turn the canvas into a PNG file and "click" a download link
  out.toBlob((blob) => {
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `add-and-pass-on-${gameCode}.png`;
    a.click();
  }, 'image/png');
});

// Go back to the start screen (the address without ?game=)
$('again-btn').addEventListener('click', () => {
  location.href = location.pathname;
});


// Make sure the canvas font has loaded, then redraw, so typed
// text never shows up in the fallback font.
document.fonts.load(`56px ${TEXT_FONT}`).then(() => render());

// Go!
boot();