import {
  db,
  isFirebaseConfigured,
  ref,
  get,
  set,
  update,
  onValue,
  runTransaction,
  onDisconnect,
} from './firebase.js';

const ROOM_TTL_MS = 30 * 60 * 1000; // 30 minutes
const WRITE_TIMEOUT_MS = 8000;
const ALPHABET = 'abcdefghjkmnpqrstuvwxyz23456789';
const WIN_LINES = [
  [0, 1, 2], [3, 4, 5], [6, 7, 8],
  [0, 3, 6], [1, 4, 7], [2, 5, 8],
  [0, 4, 8], [2, 4, 6],
];
const CENTERS = [
  [16.67, 16.67], [50, 16.67], [83.33, 16.67],
  [16.67, 50],    [50, 50],    [83.33, 50],
  [16.67, 83.33], [50, 83.33], [83.33, 83.33],
];

const $ = (id) => document.getElementById(id);

let selectedMark = 'X';
let activeCode = null;
let myMark = null;
let myToken = null;
let inMatch = false;
let currentRoom = null;
let unsubscribe = null;
let presenceRef = null;
let lookupTimer = null;
let lookupSeq = 0;
let isSubmittingMove = false;
let revealInviteOnLeft = false;
let muted = safeGetLocal('gridly_muted') === '1';

if (window.location.protocol === 'file:') {
  $('protocol-warning').hidden = false;
}

// --- Safe storage & URL helpers ---
function safeGetLocal(key) {
  try { return localStorage.getItem(key); } catch { return null; }
}
function safeSetLocal(key, val) {
  try { localStorage.setItem(key, val); } catch { /* ignore */ }
}
function safeGetSession(key) {
  try { return sessionStorage.getItem(key); } catch { return null; }
}
function safeSetSession(key, val) {
  try { sessionStorage.setItem(key, val); } catch { /* ignore */ }
}
function safeRemoveSession(key) {
  try { sessionStorage.removeItem(key); } catch { /* ignore */ }
}
function safeReplaceUrl(url) {
  try { history.replaceState({}, '', url); } catch { /* ignore */ }
}

// --- Core helpers ---
function cleanName(raw, fallback) {
  const name = (raw || '').replace(/\s+/g, ' ').trim().slice(0, 24);
  return name || fallback;
}

function randomChunk(len) {
  const bytes = new Uint8Array(len);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => ALPHABET[b % ALPHABET.length]).join('');
}

function generateRoomCode() {
  return `${randomChunk(3)}-${randomChunk(3)}`;
}

function generateToken() {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

function parseRoomCode(raw) {
  if (!raw) return null;
  const text = raw.trim().toLowerCase();
  const match = text.match(/[?&]room=([a-z0-9-]+)/i) || text.match(/\/play\/([a-z0-9-]+)/i);
  const chars = (match ? match[1] : text).replace(/[^a-z0-9]/g, '');
  return chars.length === 6 ? `${chars.slice(0, 3)}-${chars.slice(3, 6)}` : null;
}

function shareUrl(code) {
  const base = `${window.location.origin}${window.location.pathname}`;
  return `${base}?room=${encodeURIComponent(code)}`;
}

function normalizeBoard(rawBoard) {
  const out = Array(9).fill('');
  if (rawBoard) {
    for (let i = 0; i < 9; i++) {
      const val = rawBoard[i];
      out[i] = val === 'X' || val === 'O' ? val : '';
    }
  }
  return out;
}

function toArray(value) {
  if (Array.isArray(value)) return value.filter((item) => item !== undefined && item !== null);
  if (value && typeof value === 'object') return Object.values(value);
  return [];
}

function withTimeout(promise, ms, label) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => {
      reject(new Error(`${label} timed out. Check your internet connection and databaseURL in firebase.js.`));
    }, ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

function explainFirebaseError(err) {
  if (!isFirebaseConfigured || !db) {
    return 'Paste your real firebaseConfig (including databaseURL) into firebase.js first.';
  }
  const msg = String(err?.message || '').toLowerCase();
  const code = String(err?.code || '').toLowerCase();
  if (code.includes('permission_denied') || code.includes('permission-denied') || msg.includes('permission_denied')) {
    return 'Realtime Database blocked this request (PERMISSION_DENIED). Publish the Realtime Database rules in Firebase Console.';
  }
  if (msg.includes('network') || code.includes('unavailable')) {
    return 'Cannot reach Realtime Database right now. Check your internet connection and databaseURL.';
  }
  return err?.message || 'Unexpected Firebase error. Open the browser console for details.';
}

function checkOutcome(board) {
  for (const [a, b, c] of WIN_LINES) {
    if (board[a] && board[a] === board[b] && board[a] === board[c]) {
      return { outcome: board[a], winningLine: [a, b, c] };
    }
  }
  if (board.every((cell) => cell === 'X' || cell === 'O')) {
    return { outcome: 'draw', winningLine: [] };
  }
  return { outcome: '', winningLine: [] };
}

function beep(freq, dur = 0.12, type = 'triangle', delay = 0) {
  if (muted) return;
  const Ctx = window.AudioContext || window.webkitAudioContext;
  if (!Ctx) return;
  const ctx = beep.ctx || (beep.ctx = new Ctx());
  if (ctx.state === 'suspended') ctx.resume().catch(() => {});
  const now = ctx.currentTime + delay;
  const osc = ctx.createOscillator();
  const gain = ctx.createGain();
  osc.type = type;
  osc.frequency.setValueAtTime(freq, now);
  gain.gain.setValueAtTime(0.0001, now);
  gain.gain.exponentialRampToValueAtTime(0.07, now + 0.015);
  gain.gain.exponentialRampToValueAtTime(0.0001, now + dur);
  osc.connect(gain);
  gain.connect(ctx.destination);
  osc.start(now);
  osc.stop(now + dur + 0.02);
}

async function copyText(text, btnEl, defaultText) {
  let ok = false;
  if (navigator.clipboard && window.isSecureContext) {
    try {
      await navigator.clipboard.writeText(text);
      ok = true;
    } catch {
      ok = false;
    }
  }
  if (!ok) {
    try {
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.setAttribute('readonly', '');
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      ok = document.execCommand('copy');
      document.body.removeChild(ta);
    } catch {
      ok = false;
    }
  }
  btnEl.textContent = ok ? 'Copied' : 'Select link';
  setTimeout(() => { btnEl.textContent = defaultText; }, 1700);
}

function setShareLinkEl(el, url) {
  el.href = url;
  el.textContent = url.replace(/^https?:\/\//, '');
}

function showMatchError(message) {
  const el = $('match-error');
  el.textContent = message;
  el.hidden = !message;
}

function isRoomExpired(room, now = Date.now()) {
  if (!room || room.expired) return true;

  const px = room.players?.X;
  const po = room.players?.O;
  const playerCount = (px ? 1 : 0) + (po ? 1 : 0);
  const connectedCount =
    (px && px.connected !== false ? 1 : 0) +
    (po && po.connected !== false ? 1 : 0);

  // If a match already started and both players left, expire immediately
  // even if less than 30 minutes have passed.
  if (playerCount === 0 && room.hadTwoPlayers) return true;

  // Two players in the match never expire, even after 30 minutes.
  if (playerCount === 2) return false;

  // A live player staying in an active match keeps the link alive
  // so they can share it with a new player even after 30 minutes.
  if (connectedCount >= 1 && room.hadTwoPlayers) return false;

  // Room not in use (never started a 2-player match, or empty):
  // must expire after 30 minutes of generation.
  if (!room.hadTwoPlayers || playerCount === 0) {
    if (typeof room.createdAt === 'number' && now - room.createdAt >= ROOM_TTL_MS) {
      return true;
    }
    return typeof room.expiresAt === 'number' && room.expiresAt <= now;
  }

  // Single disconnected player after a match started:
  // expires after 30 minutes of inactivity.
  return typeof room.expiresAt === 'number' && room.expiresAt <= now;
}

function cleanupPresence(markOffline = true) {
  if (presenceRef) {
    const oldRef = presenceRef;
    presenceRef = null;
    onDisconnect(oldRef).cancel().catch(() => {});
    if (markOffline) set(oldRef, false).catch(() => {});
  }
}

function attachPresence(code, mark) {
  if (!db || !code || !mark) return;
  cleanupPresence();
  presenceRef = ref(db, `rooms/${code}/players/${mark}/connected`);
  set(presenceRef, true).catch(() => {});
  onDisconnect(presenceRef).set(false).catch(() => {});
}

// --- Tabs & Mark Picker ---
function switchTab(tab) {
  const isHost = tab === 'host';
  $('tab-host').classList.toggle('active', isHost);
  $('tab-host').setAttribute('aria-selected', String(isHost));
  $('tab-join').classList.toggle('active', !isHost);
  $('tab-join').setAttribute('aria-selected', String(!isHost));
  $('panel-host').hidden = !isHost;
  $('panel-join').hidden = isHost;
}

function resetPendingHostRoom() {
  if (!inMatch) {
    if (unsubscribe) { unsubscribe(); unsubscribe = null; }
    cleanupPresence();
    activeCode = null;
    myMark = null;
    myToken = null;
    currentRoom = null;
    $('share-box').hidden = true;
    $('create-btn').textContent = 'Generate shareable link';
  }
}

function setMarkChoice(mark) {
  if (selectedMark !== mark) resetPendingHostRoom();
  selectedMark = mark;
  $('pick-x').className = `mark-card ${mark === 'X' ? 'selected-x' : ''}`;
  $('pick-o').className = `mark-card ${mark === 'O' ? 'selected-o' : ''}`;
  $('pick-x').setAttribute('aria-pressed', String(mark === 'X'));
  $('pick-o').setAttribute('aria-pressed', String(mark === 'O'));
  const other = mark === 'X' ? 'O' : 'X';
  $('assign-hint').innerHTML =
    `Your friend will automatically play as <strong class="mark-${other.toLowerCase()}">${other}</strong> when they open the link.`;
}

// --- Views ---
function showLobby() {
  inMatch = false;
  showMatchError('');
  $('lobby-view').hidden = false;
  $('match-view').hidden = true;
  $('lobby-pill').hidden = false;
  $('match-controls').hidden = true;
  $('back-btn').hidden = true;
}

function showMatch() {
  if (!activeCode) return;
  inMatch = true;
  revealInviteOnLeft = false;
  showMatchError('');
  $('lobby-view').hidden = true;
  $('match-view').hidden = false;
  $('lobby-pill').hidden = true;
  $('match-controls').hidden = false;
  $('back-btn').hidden = false;
  setShareLinkEl($('match-share-url'), shareUrl(activeCode));
  $('match-opponent-mark').textContent = `Opponent gets ${myMark === 'X' ? 'O' : 'X'}`;
}

function leaveRoom() {
  if (unsubscribe) {
    unsubscribe();
    unsubscribe = null;
  }
  cleanupPresence();
  activeCode = null;
  myMark = null;
  myToken = null;
  currentRoom = null;
  revealInviteOnLeft = false;
  $('share-box').hidden = true;
  $('create-btn').textContent = 'Generate shareable link';
  $('create-error').hidden = true;
  $('join-error').hidden = true;
  safeReplaceUrl(window.location.pathname);
  showLobby();
  switchTab('host');
}

// --- Realtime Subscription ---
function subscribeRoom(code) {
  if (unsubscribe) unsubscribe();
  let prevMoves = -1;
  let prevStatus = null;

  if (myMark) attachPresence(code, myMark);

  unsubscribe = onValue(
    ref(db, `rooms/${code}`),
    (snap) => {
      if (!snap.exists()) {
        if (inMatch) showMatchError('This room was deleted or expired.');
        return;
      }

      const room = snap.val();
      const board = normalizeBoard(room.board);
      const movesNow = board.filter(Boolean).length;

      // Auto-enter match when Player 2 joins
      if (!inMatch && room.players?.X && room.players?.O) {
        $('waiting-status').textContent = 'Player 2 connected!';
        beep(520, 0.14, 'sine', 0);
        beep(680, 0.18, 'sine', 0.08);
        safeReplaceUrl(`?room=${encodeURIComponent(code)}`);
        showMatch();
      }

      if (prevStatus !== null) {
        if (room.status === 'finished' && prevStatus !== 'finished') {
          if (room.outcome === 'draw') beep(360, 0.18, 'triangle');
          else beep(room.outcome === myMark ? 660 : 320, 0.25, 'sine');
        } else if (movesNow > prevMoves && room.status === 'playing') {
          beep(room.turn === myMark ? 400 : 540, 0.1, 'triangle');
        }
      }

      prevMoves = movesNow;
      prevStatus = room.status;
      currentRoom = room;
      if (inMatch) renderRoom(room);
    },
    (err) => {
      console.error('Realtime Database listener error:', err);
      const msg = explainFirebaseError(err);
      if (inMatch) {
        showMatchError(msg);
      } else {
        $('create-error').textContent = msg;
        $('create-error').hidden = false;
      }
    }
  );
}

// --- Create Room ---
async function createRoom(e) {
  if (e) e.preventDefault();
  $('create-error').hidden = true;

  if (!isFirebaseConfigured || !db) {
    $('create-error').textContent = explainFirebaseError(null);
    $('create-error').hidden = false;
    return;
  }

  const name = cleanName($('host-name').value, '');
  if (!name) {
    $('create-error').textContent = 'Please enter your name.';
    $('create-error').hidden = false;
    $('host-name').focus();
    return;
  }
  safeSetLocal('gridly_name', name);

  const btn = $('create-btn');
  btn.disabled = true;
  btn.textContent = 'Creating live room...';

  if (unsubscribe) {
    unsubscribe();
    unsubscribe = null;
  }
  cleanupPresence();

  try {
    const code = generateRoomCode();
    const token = generateToken();
    const now = Date.now();
    const hostPlayer = {
      name,
      mark: selectedMark,
      isHost: true,
      wins: 0,
      connected: true,
      token,
    };

    const roomData = {
      code,
      status: 'waiting',
      board: Array(9).fill(''),
      turn: 'X',
      startingMark: 'X',
      round: 1,
      draws: 0,
      outcome: '',
      hadTwoPlayers: false,
      expired: false,
      players: {
        [selectedMark]: hostPlayer,
      },
      createdAt: now,
      expiresAt: now + ROOM_TTL_MS,
    };

    await withTimeout(set(ref(db, `rooms/${code}`), roomData), WRITE_TIMEOUT_MS, 'Creating room');

    activeCode = code;
    myMark = selectedMark;
    myToken = token;
    currentRoom = roomData;
    safeSetSession(`gridly_token_${code}`, token);

    const url = shareUrl(code);
    setShareLinkEl($('share-url'), url);
    $('waiting-status').textContent = 'Waiting for player 2';
    $('share-box').hidden = false;
    btn.textContent = 'Generate new link';

    subscribeRoom(code);
  } catch (err) {
    console.error('Create room failed:', err);
    $('create-error').textContent = explainFirebaseError(err);
    $('create-error').hidden = false;
    btn.textContent = 'Generate shareable link';
  } finally {
    btn.disabled = false;
  }
}

// --- Lookup Room Preview ---
async function lookupRoom(raw) {
  const mySeq = ++lookupSeq;
  const code = parseRoomCode(raw);
  const banner = $('invite-banner');
  const title = $('invite-title');
  const sub = $('invite-subtitle');
  const badge = $('invite-badge');
  sub.hidden = false;

  if (!code) {
    banner.className = 'invite-banner is-o';
    title.textContent = 'Enter a room code to join';
    sub.textContent = 'You are automatically assigned the remaining icon';
    badge.textContent = 'O';
    badge.className = 'invite-badge mark-o';
    badge.hidden = false;
    return;
  }

  if (!isFirebaseConfigured || !db) {
    banner.className = 'invite-banner is-error';
    title.textContent = 'Firebase not configured';
    sub.textContent = 'Paste your firebaseConfig (with databaseURL) in firebase.js first.';
    badge.hidden = true;
    return;
  }

  try {
    const snap = await withTimeout(get(ref(db, `rooms/${code}`)), WRITE_TIMEOUT_MS, 'Checking room');
    if (mySeq !== lookupSeq) return;

    if (!snap.exists()) {
      banner.className = 'invite-banner is-error';
      title.textContent = 'Room not found';
      sub.textContent = 'Double-check the link or ask your friend for a new one.';
      badge.hidden = true;
      return;
    }

    const room = snap.val();
    if (isRoomExpired(room)) {
      banner.className = 'invite-banner is-error';
      title.textContent = 'Game link expired!';
      sub.textContent = '';
      sub.hidden = true;
      badge.hidden = true;
      return;
    }

    const available = !room.players?.X ? 'X' : !room.players?.O ? 'O' : null;
    if (!available) {
      banner.className = 'invite-banner is-error';
      title.textContent = 'Match is already full';
      sub.textContent = '';
      sub.hidden = true;
      badge.hidden = true;
      return;
    }

    const host = room.players?.X?.isHost
      ? room.players.X
      : room.players?.O?.isHost
        ? room.players.O
        : room.players?.X || room.players?.O;
    banner.className = `invite-banner ${available === 'X' ? 'is-x' : 'is-o'}`;
    title.textContent = `${host?.name || 'Your friend'} invited you to a match`;
    sub.textContent = `You are automatically assigned ${available}`;
    badge.textContent = available;
    badge.className = `invite-badge ${available === 'X' ? 'mark-x' : 'mark-o'}`;
    badge.hidden = false;
  } catch (err) {
    if (mySeq !== lookupSeq) return;
    console.error('Lookup failed:', err);
    banner.className = 'invite-banner is-error';
    title.textContent = 'Could not check room';
    sub.textContent = explainFirebaseError(err);
    badge.hidden = true;
  }
}

// --- Join Room ---
async function joinRoom(e) {
  e.preventDefault();
  $('join-error').hidden = true;

  if (!isFirebaseConfigured || !db) {
    $('join-error').textContent = explainFirebaseError(null);
    $('join-error').hidden = false;
    return;
  }

  const code = parseRoomCode($('join-input').value);
  if (!code) {
    $('join-error').textContent = 'Enter a valid room link or 6-character code.';
    $('join-error').hidden = false;
    return;
  }

  const name = cleanName($('guest-name').value, '');
  if (!name) {
    $('join-error').textContent = 'Please enter your name.';
    $('join-error').hidden = false;
    $('guest-name').focus();
    return;
  }
  safeSetLocal('gridly_name', name);
  const btn = $('join-btn');
  btn.disabled = true;
  btn.textContent = 'Joining match...';

  try {
    const savedToken = safeGetSession(`gridly_token_${code}`);
    const roomRef = ref(db, `rooms/${code}`);

    const checkSnap = await withTimeout(get(roomRef), WRITE_TIMEOUT_MS, 'Checking room');
    if (!checkSnap.exists()) {
      throw new Error('Room not found or expired.');
    }

    let joinedMark = null;
    let joinedToken = null;
    let failReason = null;

    const txResult = await withTimeout(
      runTransaction(roomRef, (room) => {
        // RTDB invokes transaction once with cached null before server value
        if (room === null) return room;

        joinedMark = null;
        joinedToken = null;
        failReason = null;

        const players = room.players || {};
        if (savedToken && players.X?.token === savedToken) {
          joinedMark = 'X';
          joinedToken = savedToken;
          players.X.connected = true;
          room.players = players;
          return room;
        }
        if (savedToken && players.O?.token === savedToken) {
          joinedMark = 'O';
          joinedToken = savedToken;
          players.O.connected = true;
          room.players = players;
          return room;
        }

        if (isRoomExpired(room)) {
          failReason = 'Game link expired!';
          return undefined;
        }

        const available = !players.X ? 'X' : !players.O ? 'O' : null;
        if (!available) {
          failReason = 'This match already has two players.';
          return undefined;
        }

        const token = generateToken();
        joinedMark = available;
        joinedToken = token;
        players[available] = {
          name,
          mark: available,
          isHost: false,
          wins: 0,
          connected: true,
          token,
        };

        room.players = players;
        room.status = 'playing';
        room.hadTwoPlayers = true;
        room.leftBy = null;
        room.turn = room.startingMark || 'X';
        room.expiresAt = Date.now() + ROOM_TTL_MS;
        return room;
      }),
      WRITE_TIMEOUT_MS,
      'Joining room'
    );

    if (!txResult.committed || !joinedMark || !joinedToken) {
      throw new Error(failReason || 'Could not join that room.');
    }

    activeCode = code;
    myMark = joinedMark;
    myToken = joinedToken;
    safeSetSession(`gridly_token_${code}`, joinedToken);
    safeReplaceUrl(`?room=${encodeURIComponent(code)}`);
    showMatch();
    subscribeRoom(code);
  } catch (err) {
    console.error('Join failed:', err);
    $('join-error').textContent = explainFirebaseError(err);
    $('join-error').hidden = false;
  } finally {
    btn.disabled = false;
    btn.textContent = 'Join live match';
  }
}

// --- Gameplay ---
async function makeMove(index) {
  if (!activeCode || !myMark || !myToken || !db || isSubmittingMove) return;
  isSubmittingMove = true;
  showMatchError('');
  const roomRef = ref(db, `rooms/${activeCode}`);

  try {
    await runTransaction(roomRef, (room) => {
      if (room === null) return room;

      const seat = room.players?.[myMark];
      const board = normalizeBoard(room.board);

      if (room.status !== 'playing' || !seat || seat.token !== myToken) return undefined;
      if (room.turn !== myMark || board[index] !== '') return undefined;

      board[index] = myMark;
      room.board = board;
      room.expiresAt = Date.now() + ROOM_TTL_MS;

      const { outcome, winningLine } = checkOutcome(board);
      if (outcome) {
        room.status = 'finished';
        room.outcome = outcome;
        room.winningLine = winningLine.length ? winningLine : null;
        room.rematchVotes = null;

        if (outcome === 'draw') {
          room.draws = (room.draws || 0) + 1;
        } else {
          room.players[outcome].wins = (room.players[outcome].wins || 0) + 1;
        }

        const winnerName = outcome === 'draw' ? '' : (room.players[outcome]?.name || `Player ${outcome}`);
        const prevHistory = toArray(room.history);
        room.history = [
          {
            round: room.round || 1,
            outcome,
            winnerName,
            moves: board.filter(Boolean).length,
          },
          ...prevHistory,
        ].slice(0, 8);
      } else {
        room.turn = room.turn === 'X' ? 'O' : 'X';
      }

      return room;
    });
  } catch (err) {
    console.error('Move failed:', err);
    showMatchError(explainFirebaseError(err));
  } finally {
    isSubmittingMove = false;
  }
}

async function toggleRematch() {
  if (!activeCode || !myMark || !myToken || !db) return;
  const roomRef = ref(db, `rooms/${activeCode}`);

  try {
    await runTransaction(roomRef, (room) => {
      if (room === null) return room;
      if (room.status !== 'finished') return undefined;
      if (room.players?.[myMark]?.token !== myToken) return undefined;

      const votes = new Set(toArray(room.rematchVotes));
      if (votes.has(myMark)) votes.delete(myMark);
      else votes.add(myMark);

      if (votes.has('X') && votes.has('O')) {
        const nextStarter = room.startingMark === 'X' ? 'O' : 'X';
        room.status = 'playing';
        room.board = Array(9).fill('');
        room.startingMark = nextStarter;
        room.turn = nextStarter;
        room.outcome = '';
        room.winningLine = null;
        room.rematchVotes = null;
        room.round = (room.round || 1) + 1;
        room.expiresAt = Date.now() + ROOM_TTL_MS;
      } else {
        room.rematchVotes = Array.from(votes);
      }

      return room;
    });
  } catch (err) {
    showMatchError(explainFirebaseError(err));
  }
}

async function leaveMatch() {
  if (!activeCode || !myMark || !myToken || !db) {
    leaveRoom();
    return;
  }

  const code = activeCode;
  const mark = myMark;
  const token = myToken;
  const btn = $('leave-match-btn');
  btn.disabled = true;

  if (unsubscribe) {
    unsubscribe();
    unsubscribe = null;
  }
  cleanupPresence(false);

  try {
    await runTransaction(ref(db, `rooms/${code}`), (room) => {
      if (room === null) return room;

      const players = room.players || {};
      const seat = players[mark];
      if (!seat || seat.token !== token) return undefined;

      const now = Date.now();
      const other = mark === 'X' ? 'O' : 'X';
      room.leftBy = seat.name || `Player ${mark}`;
      delete players[mark];
      if (players[other]) players[other].wins = 0;

      const remaining = (players.X ? 1 : 0) + (players.O ? 1 : 0);
      room.players = players;
      room.status = 'waiting';
      room.board = Array(9).fill('');
      room.startingMark = 'X';
      room.turn = 'X';
      room.round = 1;
      room.draws = 0;
      room.outcome = '';
      room.winningLine = null;
      room.rematchVotes = null;
      room.history = null;

      if (remaining === 0) {
        const createdAt = typeof room.createdAt === 'number' ? room.createdAt : now;
        if (room.hadTwoPlayers || now - createdAt >= ROOM_TTL_MS) {
          room.expired = true;
          room.expiresAt = now - 1;
        } else {
          room.expiresAt = createdAt + ROOM_TTL_MS;
        }
      } else {
        room.expiresAt = now + ROOM_TTL_MS;
      }
      return room;
    });
  } catch (err) {
    console.error('Leave match failed:', err);
  } finally {
    btn.disabled = false;
  }

  safeRemoveSession(`gridly_token_${code}`);
  leaveRoom();
}

// --- Render ---
function renderRoom(room) {
  const px = room.players?.X || null;
  const po = room.players?.O || null;
  const board = normalizeBoard(room.board);
  const winningLine = toArray(room.winningLine);
  const isPlaying = room.status === 'playing';
  const isFinished = room.status === 'finished';
  const isWaiting = room.status === 'waiting';
  const hasLeft = isWaiting && Boolean(room.leftBy);
  if (!hasLeft) revealInviteOnLeft = false;

  const subX = px ? (px.connected === false ? 'Away' : '') : 'Waiting';
  $('name-x').textContent = px ? `${px.name}${myMark === 'X' ? ' (You)' : ''}` : 'Open slot';
  $('sub-x').textContent = subX;
  $('sub-x').hidden = !subX;
  $('score-x').textContent = String(px?.wins ?? 0);
  $('card-x').className = `player-card ${isPlaying && room.turn === 'X' ? 'active-x' : ''}`;

  const subO = po ? (po.connected === false ? 'Away' : '') : 'Waiting';
  $('name-o').textContent = po ? `${po.name}${myMark === 'O' ? ' (You)' : ''}` : 'Open slot';
  $('sub-o').textContent = subO;
  $('sub-o').hidden = !subO;
  $('score-o').textContent = String(po?.wins ?? 0);
  $('card-o').className = `player-card reverse ${isPlaying && room.turn === 'O' ? 'active-o' : ''}`;

  $('round-label').textContent = `Round ${room.round || 1}`;
  $('draw-label').textContent = `${room.draws || 0} ${(room.draws || 0) === 1 ? 'draw' : 'draws'}`;
  const scoreboardEl = document.querySelector('.scoreboard');
  const boardShellEl = document.querySelector('.board-shell');
  if (scoreboardEl) scoreboardEl.hidden = hasLeft;
  if (boardShellEl) boardShellEl.hidden = hasLeft;
  $('left-card').hidden = !hasLeft;
  $('match-invite').hidden = hasLeft ? !revealInviteOnLeft : !isWaiting;
  $('leave-match-wrap').hidden = hasLeft;

  const h = $('status-headline');
  const sub = $('status-sub');
  if (isWaiting) {
    if (hasLeft) {
      h.textContent = `${room.leftBy} has left`;
      h.className = '';
      sub.textContent = '';
    } else {
      h.textContent = 'Waiting for player 2 to join';
      h.className = 'mark-o';
      sub.textContent = '';
    }
  } else if (isFinished) {
    if (room.outcome === 'draw') {
      h.textContent = "It's a draw!";
      h.className = '';
    } else {
      const winnerName = room.players?.[room.outcome]?.name || `Player ${room.outcome}`;
      h.textContent = `${winnerName} has won!`;
      h.className = room.outcome === 'X' ? 'mark-x' : 'mark-o';
    }
    sub.textContent = '';
  } else {
    const activeName = room.players?.[room.turn]?.name || room.turn;
    h.textContent = room.turn === myMark ? 'Your turn' : `${activeName}'s turn`;
    h.className = room.turn === 'X' ? 'mark-x' : 'mark-o';
    sub.textContent = room.turn === myMark
      ? `Tap an empty square to place your ${myMark}.`
      : `Waiting for ${activeName} to move.`;
  }

  const boardEl = $('board');
  const winSet = new Set(winningLine);
  boardEl.innerHTML = '';

  board.forEach((cell, i) => {
    const btn = document.createElement('button');
    const playable = isPlaying && room.turn === myMark && cell === '';
    btn.type = 'button';
    btn.disabled = !playable;
    btn.className = `cell ${playable ? 'playable' : ''} ${winSet.has(i) ? (cell === 'X' ? 'win-x' : 'win-o') : ''}`;
    btn.setAttribute('aria-label', `Square ${i + 1}, ${cell || 'empty'}`);
    if (cell) {
      const span = document.createElement('span');
      span.className = `glyph ${cell === 'X' ? 'mark-x' : 'mark-o'}`;
      span.textContent = cell;
      btn.appendChild(span);
    }
    btn.addEventListener('click', () => makeMove(i));
    boardEl.appendChild(btn);
  });

  const svg = $('win-line-svg');
  if (winningLine.length === 3) {
    const [x1, y1] = CENTERS[winningLine[0]];
    const [x2, y2] = CENTERS[winningLine[2]];
    const line = $('win-line');
    line.setAttribute('x1', x1);
    line.setAttribute('y1', y1);
    line.setAttribute('x2', x2);
    line.setAttribute('y2', y2);
    line.setAttribute('stroke', room.outcome === 'X' ? '#FF2E93' : '#00F5D4');
    svg.hidden = false;
  } else {
    svg.hidden = true;
  }

  $('result-card').hidden = !isFinished;
  if (isFinished) {
    const votes = toArray(room.rematchVotes);
    const other = myMark === 'X' ? 'O' : 'X';
    const iVoted = votes.includes(myMark);
    const otherVoted = votes.includes(other);
    $('result-title').textContent = h.textContent;
    $('result-sub').textContent = otherVoted && !iVoted
      ? `${room.players?.[other]?.name || 'Opponent'} wants a rematch.`
      : iVoted && !otherVoted
        ? `Waiting for ${room.players?.[other]?.name || 'opponent'} to accept...`
        : 'Starting player alternates next round.';
    $('rematch-btn').textContent = iVoted ? 'Cancel rematch' : otherVoted ? 'Accept rematch' : 'Play again';
  }

  const hist = toArray(room.history);
  $('history-section').hidden = hist.length === 0;
  const list = $('history-list');
  list.innerHTML = '';
  hist.slice(0, 5).forEach((entry) => {
    const row = document.createElement('div');
    row.className = 'history-item';
    const rNum = document.createElement('span');
    rNum.className = 'mono muted';
    rNum.textContent = `R${entry.round}`;
    const label = document.createElement('span');
    label.className = entry.outcome === 'X' ? 'mark-x' : entry.outcome === 'O' ? 'mark-o' : '';
    label.textContent = entry.outcome === 'draw' ? 'Draw' : `${entry.winnerName} (${entry.outcome})`;
    const moves = document.createElement('span');
    moves.className = 'mono muted';
    moves.textContent = `${entry.moves} moves`;
    row.append(rNum, label, moves);
    list.appendChild(row);
  });
}

// --- Events & Boot ---
$('tab-host').addEventListener('click', () => switchTab('host'));
$('tab-join').addEventListener('click', () => switchTab('join'));
$('pick-x').addEventListener('click', () => setMarkChoice('X'));
$('pick-o').addEventListener('click', () => setMarkChoice('O'));
$('panel-host').addEventListener('submit', createRoom);
$('panel-join').addEventListener('submit', joinRoom);
$('open-room-btn').addEventListener('click', () => {
  showMatch();
  if (currentRoom) renderRoom(currentRoom);
});
$('back-btn').addEventListener('click', () => { if (inMatch) leaveMatch(); });
$('brand-home').addEventListener('click', () => { if (inMatch) leaveMatch(); });
$('brand-home').addEventListener('keydown', (e) => {
  if ((e.key === 'Enter' || e.key === ' ') && inMatch) leaveMatch();
});
$('new-room-btn').addEventListener('click', leaveMatch);
$('rematch-btn').addEventListener('click', toggleRematch);
$('leave-match-btn').addEventListener('click', leaveMatch);
$('left-new-room-btn').addEventListener('click', leaveMatch);
$('left-share-btn').addEventListener('click', () => {
  if (!activeCode) return;
  revealInviteOnLeft = true;
  $('match-invite').hidden = false;
  copyText(shareUrl(activeCode), $('left-share-btn'), 'Share game link');
});

$('copy-btn').addEventListener('click', () => activeCode && copyText(shareUrl(activeCode), $('copy-btn'), 'Copy'));
$('match-copy-btn').addEventListener('click', () => activeCode && copyText(shareUrl(activeCode), $('match-copy-btn'), 'Copy'));

$('mute-btn').textContent = muted ? '🔇' : '🔊';
$('mute-btn').addEventListener('click', () => {
  muted = !muted;
  safeSetLocal('gridly_muted', muted ? '1' : '0');
  $('mute-btn').textContent = muted ? '🔇' : '🔊';
});

$('join-input').addEventListener('input', (e) => {
  clearTimeout(lookupTimer);
  lookupTimer = setTimeout(() => lookupRoom(e.target.value), 200);
});

const urlRoom = parseRoomCode(new URLSearchParams(window.location.search).get('room'));
if (urlRoom) {
  const savedToken = safeGetSession(`gridly_token_${urlRoom}`);
  if (savedToken && isFirebaseConfigured && db) {
    get(ref(db, `rooms/${urlRoom}`))
      .then((snap) => {
        if (snap.exists()) {
          const r = snap.val();
          const seat = r.players?.X?.token === savedToken ? 'X' : r.players?.O?.token === savedToken ? 'O' : null;
          if (seat && !isRoomExpired(r)) {
            activeCode = urlRoom;
            myMark = seat;
            myToken = savedToken;
            showMatch();
            subscribeRoom(urlRoom);
            return;
          }
        }
        switchTab('join');
        $('join-input').value = urlRoom;
        lookupRoom(urlRoom);
      })
      .catch(() => {
        switchTab('join');
        $('join-input').value = urlRoom;
        lookupRoom(urlRoom);
      });
  } else {
    switchTab('join');
    $('join-input').value = urlRoom;
    lookupRoom(urlRoom);
  }
}