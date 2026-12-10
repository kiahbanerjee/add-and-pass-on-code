/* =============================================================
   ADD AND PASS ON — database (Firebase Firestore)
   -------------------------------------------------------------
   Every game is one document in a Firestore collection called
   "games". Its id is the room code, e.g. "ADD-7K2P":

   {
     code:          "ADD-7K2P",
     totalSections: 4,
     status:        "created" | "in-transit" | "delivered",
     sections:      [ { n: 1, image: "data:image/jpeg...", name: "Maya", date: "2026-12-08T..." }, ... ],
     lockedUntil:   1765200000000,  // time (in ms) when the current lock runs out, 0 = unlocked
     lockedBy:      "k3j2..."       // which device holds the lock ('' = nobody)
   }

   script.js only uses the five things exported from this file.
   ============================================================= */

// Firebase is loaded straight from Google's servers ("CDN"),
// so there's nothing to install.
import { initializeApp } from 'https://www.gstatic.com/firebasejs/10.12.2/firebase-app.js';
import {
  getFirestore, doc, getDoc, runTransaction, onSnapshot,
} from 'https://www.gstatic.com/firebasejs/10.12.2/firebase-firestore.js';


/* -------------------------------------------------------------
   1. YOUR FIREBASE CONFIG
   Paste the values from the Firebase console here
   (Project settings → General → Your apps → Config).
   These values are not secret: they only say WHICH project to
   talk to. The security rules decide what anyone can do.
   ------------------------------------------------------------- */
const firebaseConfig = {
  apiKey:            'AIzaSyAnIaRW71fQR6OJCCPEZCt8tcrnA8f9xD8',
  authDomain:        'add-and-pass-on.firebaseapp.com',
  projectId:         'add-and-pass-on',
  storageBucket:     'add-and-pass-on.firebasestorage.app',
  messagingSenderId: '933793508423',
  appId:             '1:933793508423:web:3cb1151f09d765f5a85562',
};


/* -------------------------------------------------------------
   2. CONNECT
   ------------------------------------------------------------- */
// true once you've pasted a real config above
export const isConfigured = !firebaseConfig.apiKey.startsWith('PASTE');

const db = isConfigured ? getFirestore(initializeApp(firebaseConfig)) : null;

export const LOCK_MINUTES = 120;   // 2 hours to finish a section

// A reference ("address") to one game document
const gameRef = (code) => doc(db, 'games', code);

// Make a code like "ADD-7K2P". Letters that look alike
// (0/O, 1/I/L) are left out so codes are easy to read aloud.
function makeCode() {
  const chars = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
  let code = '';
  for (let i = 0; i < 4; i++) {
    code += chars[Math.floor(Math.random() * chars.length)];
  }
  return 'ADD-' + code;
}

/* A note on "transactions": runTransaction reads a document and
   then writes it, and Firebase guarantees that nobody else
   changed it in between. If two people open the link at the same
   moment, only one of them gets the lock. */


/* -------------------------------------------------------------
   3. CREATE A NEW GAME → returns its code
   ------------------------------------------------------------- */
export async function createGame(totalSections) {
  // try a few codes in case one is already taken
  for (let attempt = 0; attempt < 5; attempt++) {
    const code = makeCode();
    const created = await runTransaction(db, async (t) => {
      const snap = await t.get(gameRef(code));
      if (snap.exists()) return false; // taken, try another
      t.set(gameRef(code), {
        code,
        totalSections,
        status: 'created',
        sections: [],
        lockedUntil: 0,
        lockedBy: '',
      });
      return true;
    });
    if (created) return code;
  }
  throw new Error('NO_CODE');
}


/* -------------------------------------------------------------
   3b. LOOK AT A GAME (read only — doesn't lock anything)
   Returns the game, or null if there's no game with this code.
   ------------------------------------------------------------- */
export async function getGame(code) {
  const snap = await getDoc(gameRef(code));
  return snap.exists() ? snap.data() : null;
}


/* -------------------------------------------------------------
   4. OPEN A GAME (and take the turn if it's free)
   Returns { outcome, game } where outcome is one of:
     'missing'   – no game with this code
     'delivered' – finished: show the reveal
     'turn'      – it's yours: the section is now locked for you
     'busy'      – someone else has it locked right now
     'waiting'   – you've already added a section, so no new turn
   ------------------------------------------------------------- */
export async function openTurn(code, playerId, mayTakeTurn) {
  return runTransaction(db, async (t) => {
    const snap = await t.get(gameRef(code));
    if (!snap.exists()) return { outcome: 'missing', game: null };

    const game = snap.data();
    if (game.status === 'delivered') return { outcome: 'delivered', game };
    if (!mayTakeTurn) return { outcome: 'waiting', game };

    // Is it locked by someone else, and has the lock not run out yet?
    const lockedByOther = game.lockedBy !== '' &&
                          game.lockedBy !== playerId &&
                          game.lockedUntil > Date.now();
    if (lockedByOther) return { outcome: 'busy', game };

    // Free (or the lock expired, or it's already ours): lock it for 2 hours
    const lockedUntil = Date.now() + LOCK_MINUTES * 60 * 1000;
    t.update(gameRef(code), { lockedUntil, lockedBy: playerId });
    return { outcome: 'turn', game: { ...game, lockedUntil, lockedBy: playerId } };
  });
}


/* -------------------------------------------------------------
   5. SUBMIT A SECTION → returns the updated game
   ------------------------------------------------------------- */
// `to` is the optional name on the TO line (who it's meant for next).
// It's only saved when it isn't empty.
export async function submitSection(code, playerId, image, name, to = '') {
  return runTransaction(db, async (t) => {
    const snap = await t.get(gameRef(code));
    const game = snap.data();

    // If someone else holds the lock, our 2 hours ran out and
    // they took over. (If it ran out but nobody took it, that's fine.)
    if (game.lockedBy !== playerId) throw new Error('LOST_LOCK');

    const n = game.sections.length + 1;
    const section = { n, image, name, date: new Date().toISOString() };
    if (to) section.to = to;
    const sections = [...game.sections, section];
    const status = (n === game.totalSections) ? 'delivered' : 'in-transit';

    // add the section and unlock the game for the next person
    t.update(gameRef(code), { sections, status, lockedUntil: 0, lockedBy: '' });
    return { ...game, sections, status, lockedUntil: 0, lockedBy: '' };
  });
}


/* -------------------------------------------------------------
   6. WATCH A GAME FOR CHANGES
   Calls `callback(game)` now and every time the game changes.
   Returns a function that stops watching.
   ------------------------------------------------------------- */
export function watchGame(code, callback) {
  return onSnapshot(gameRef(code), (snap) => {
    if (snap.exists()) callback(snap.data());
  });
}