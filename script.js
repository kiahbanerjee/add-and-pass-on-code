/* =============================================================
   ADD AND PASS ON — script
   -------------------------------------------------------------
   How it works, in short:
   - Every section is a 1200 × 800 canvas (6:4, postcard shape).
   - Everything a player adds (a stroke, some text, an image) is
     saved as an "item" in the `items` list.
   - The canvas is redrawn from that list whenever something
     changes. That makes Undo easy (remove the last item) and lets
     images be moved/resized after they are placed.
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

// Read the colours and font from style.css, so they only
// need to be changed in one place.
const rootStyle = getComputedStyle(document.documentElement);
const cssVar = (name) => rootStyle.getPropertyValue(name).trim();

// The colour dots in the toolbar, in this order (colours are set in style.css).
// White also works as correction fluid.
const PALETTE   = ['--ink', '--white', '--red', '--blue', '--yellow', '--green'].map(cssVar);
const CARD      = cssVar('--card');
const INK       = cssVar('--ink');
const TEXT_FONT = cssVar('--font-type');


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
let dragMode = null;       // 'move' | 'resize' | null
let dragOffset = { x: 0, y: 0 };

let stopWatching = null;   // turns off live updates on the transit screen
let justPassed = false;    // true right after this person clicks "Pass on"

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
const canvas      = $('draw-canvas');
const ctx         = canvas.getContext('2d');
const canvasWrap  = $('canvas-wrap');
const stripWrap   = $('strip-wrap');
const stripCanvas = $('strip-canvas');
const stripCtx    = stripCanvas.getContext('2d');
const label       = $('section-label');
const passBtn     = $('pass-btn');
const nameInput   = $('name-input');
const fileInput   = $('file-input');
const corpse      = $('corpse');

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

  // dashed box + corner handle around the selected image
  if (showHandles && tool === 'image' && selected) {
    const hs = handleSize();
    ctx.save();
    ctx.strokeStyle = INK;
    ctx.lineWidth = 2;
    ctx.setLineDash([10, 8]);
    ctx.strokeRect(selected.x, selected.y, selected.w, selected.h);
    ctx.setLineDash([]);
    ctx.fillStyle = INK;
    ctx.fillRect(selected.x + selected.w - hs / 2, selected.y + selected.h - hs / 2, hs, hs);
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
    c.drawImage(item.img, item.x, item.y, item.w, item.h);
  }
}

// Convert a mouse/finger position on screen into canvas pixels.
// (The canvas is displayed smaller than 1200 × 800, so we scale.)
function toCanvasPoint(e) {
  const r = canvas.getBoundingClientRect();
  return {
    x: (e.clientX - r.left) * (W / r.width),
    y: (e.clientY - r.top) * (H / r.height),
  };
}

// The resize handle is drawn bigger when the canvas is shown
// small (on a phone), so it's always big enough for a finger:
// at least ~24px on screen.
function handleSize() {
  const shown = canvas.getBoundingClientRect().width || W;
  return Math.max(24, 24 * W / shown);
}


/* -------------------------------------------------------------
   6. POINTER EVENTS (mouse, trackpad, pen and touch)
   Pointer events work the same for fingers and mice, so touch
   drawing on phones needs no extra code. (style.css sets
   touch-action: none so the page doesn't scroll while drawing.)
   ------------------------------------------------------------- */
canvas.addEventListener('pointerdown', (e) => {
  const p = toCanvasPoint(e);

  if (tool === 'draw') {
    // start a new stroke and add it to the list straight away
    activeStroke = { type: 'stroke', colour, size: BRUSH_SIZES[size], points: [p] };
    items.push(activeStroke);
    canvas.setPointerCapture(e.pointerId); // keep tracking even if pointer leaves canvas
    render();
  }

  else if (tool === 'image') {
    if (selected && isOnHandle(p, selected)) {
      dragMode = 'resize';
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
  if (tool === 'type') openTextBox(toCanvasPoint(e));
});

canvas.addEventListener('pointermove', (e) => {
  const p = toCanvasPoint(e);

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
    // keep the image's proportions while resizing
    const newW = Math.max(40, p.x - selected.x);
    selected.w = newW;
    selected.h = newW / selected.ratio;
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

// Find the top-most image under a point (newest is on top)
function imageAt(p) {
  for (let i = items.length - 1; i >= 0; i--) {
    const it = items[i];
    if (it.type === 'image' &&
        p.x >= it.x && p.x <= it.x + it.w &&
        p.y >= it.y && p.y <= it.y + it.h) {
      return it;
    }
  }
  return null;
}

// Is the point on the bottom-right resize handle?
function isOnHandle(p, img) {
  const reach = handleSize();
  return Math.abs(p.x - (img.x + img.w)) < reach &&
         Math.abs(p.y - (img.y + img.h)) < reach;
}


/* -------------------------------------------------------------
   7. TYPE TOOL
   Click the canvas: a small text box appears there.
   Enter (or clicking away) places the text. Escape cancels.
   ------------------------------------------------------------- */
function openTextBox(p) {
  // how much smaller the canvas is shown on screen than its real size
  const scale = canvas.getBoundingClientRect().width / W;

  const input = document.createElement('input');
  input.type = 'text';
  input.className = 'text-input';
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
   8. IMAGE UPLOAD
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

    const item = { type: 'image', img, ratio, w, h, x: (W - w) / 2, y: (H - h) / 2 };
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
   9. TOOLBAR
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

// Build one swatch button per palette colour
const colourGroup = $('colour-group');
PALETTE.forEach((c, i) => {
  const sw = document.createElement('button');
  sw.className = 'swatch' + (i === 0 ? ' is-active' : '');
  sw.style.background = c;
  sw.setAttribute('aria-label', 'Colour ' + c);
  sw.addEventListener('click', () => {
    colour = c;
    colourGroup.querySelectorAll('.swatch').forEach((s) => s.classList.toggle('is-active', s === sw));
  });
  colourGroup.appendChild(sw);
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
      showMessage('start-message', `No chain found with the code ${code}`);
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
  showScreen(setupScreen);
});

// "Back" → the start screen
$('back-btn').addEventListener('click', () => showScreen(startScreen));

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
    showMessage('setup-message', 'Couldn’t create a chain. Check your connection and try again');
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

// --- 10b2. Invitation: nothing is locked until "Start" ----------
function showInvite(g) {
  game = g;
  const n = g.sections.length + 1;
  const time = LOCK_MINUTES >= 60 ? `${LOCK_MINUTES / 60} hours` : `${LOCK_MINUTES} minutes`;
  $('invite-message').textContent =
    `Section ${n} of ${g.totalSections}. When you press Start, it’s yours for ${time}.`;
  setTracking(g, 'AWAITING NEXT SENDER');
  showScreen(inviteScreen);
}

$('take-btn').addEventListener('click', takeTurn);

// Try to lock the section for this person
async function takeTurn() {
  $('take-btn').disabled = true;
  try {
    const { outcome, game: g } = await openTurn(gameCode, playerId, true);
    if (outcome === 'turn')           startSection(g);
    else if (outcome === 'delivered') showReveal(g);
    else                              showTransit(g);   // someone got there first
  } catch (err) {
    console.error(err);
    showMessage('start-message', 'Couldn’t reach the database. Check your connection and reload');
    showScreen(startScreen);
  } finally {
    $('take-btn').disabled = false;
  }
}

// --- 10c. Your turn: get a blank section ready -----------------
async function startSection(g) {
  game = g;
  current = g.sections.length;
  items = [];
  selected = null;
  setTool('draw');
  label.textContent = `SECTION ${current + 1}/${g.totalSections}`;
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

// --- 10d. Pass on: save the section online --------------------
passBtn.addEventListener('click', async () => {
  // place any text that's still being typed
  if (document.activeElement && document.activeElement.classList.contains('text-input')) {
    document.activeElement.blur();
  }

  // a name is needed before passing on
  const name = nameInput.value.trim();
  if (!name) {
    nameInput.classList.add('needs-name');
    nameInput.focus();
    showMessage('play-message', 'Sign your name before passing it on');
    return;
  }
  nameInput.classList.remove('needs-name');
  showMessage('play-message', '');

  render(false);                     // redraw without selection handles
  passBtn.disabled = true;           // greyed out while posting (see style.css)

  try {
    const image = compressCanvas(canvas, IMAGE_BUDGET / game.totalSections);
    const g = await submitSection(gameCode, playerId, image, name);
    localStorage.setItem(passedKey(gameCode), String(current + 1));
    justPassed = true;
    if (g.status === 'delivered') showReveal(g);
    else showTransit(g);
  } catch (err) {
    console.error(err);
    showMessage('play-message', err.message === 'LOST_LOCK'
      ? 'Your 2 hours ran out and someone else took this section, so it wasn’t sent. Sorry!'
      : 'Couldn’t post it. Check your connection and try again');
  } finally {
    passBtn.disabled = false;
  }
});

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

// --- 10e. In transit: waiting for others -----------------------
function showTransit(g) {
  $('share-code').textContent = gameCode;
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
  let message;

  if (justPassed) {
    message = 'Send the next person this code or link'
  } else if (hasPassed(gameCode)) {
    message = busy
      ? `You’ve added your section. Someone is working on section ${n} right now.`
      : `You’ve added your section. Section ${n} of ${g.totalSections} is waiting for its next sender. Send them this code or link`;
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
  setTracking(g, busy ? 'WITH A SENDER' : 'AWAITING NEXT SENDER');
}

// Copy + share buttons
// Copy some text, then show "Copied ✓" on the button for 2 seconds
async function copyText(button, text, label) {
  try {
    await navigator.clipboard.writeText(text);
    button.textContent = 'Copied ✓';
  } catch {
    button.textContent = 'Couldn’t copy';   // e.g. an old browser
  }
  setTimeout(() => { button.textContent = label; }, 2000);
}
$('copy-code-btn').addEventListener('click', () => copyText($('copy-code-btn'), gameCode, 'Copy code'));
$('copy-btn').addEventListener('click', () => copyText($('copy-btn'), shareLink(), 'Copy link'));

// The Share button only appears on devices that support sharing (mostly phones)
if (navigator.share) $('share-btn').hidden = false;
$('share-btn').addEventListener('click', () => {
  navigator.share({
    title: 'ADD AND PASS ON',
    text: 'Your turn: add to the postcard and pass it on.',
    url: shareLink(),
  }).catch(() => { /* the person closed the share sheet: nothing to do */ });
});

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
    panel.style.animationDelay = (i * 0.6) + 's'; // each unfolds after the one above

    // label with the contributor's name
    const tag = document.createElement('span');
    tag.className = 'stamp-label';
    tag.textContent = `SECTION ${i + 1}/${g.totalSections} — FROM ${g.sections[i].name.toUpperCase()}`;

    panel.appendChild(tag);
    panel.appendChild(sectionCanvas);
    corpse.appendChild(panel);
  });

  showScreen(revealScreen);
}


/* -------------------------------------------------------------
   11. DOWNLOAD + PLAY AGAIN
   ------------------------------------------------------------- */
$('download-btn').addEventListener('click', () => {
  // one tall canvas, with all sections stacked top to bottom
  const out = document.createElement('canvas');
  out.width = W;
  out.height = H * finished.length;
  const o = out.getContext('2d');

  finished.forEach((c, i) => o.drawImage(c, 0, i * H));

  // dashed perforation lines between sections
  o.strokeStyle = INK;
  o.lineWidth = 3;
  o.setLineDash([18, 12]);
  for (let i = 1; i < finished.length; i++) {
    o.beginPath();
    o.moveTo(0, i * H);
    o.lineTo(W, i * H);
    o.stroke();
  }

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
