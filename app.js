
import {
    db,
    loginUser,
    ref,
    get,
    set,
    update,
    remove,
    onValue,
    onDisconnect,
    runTransaction
} from "./firebase.js";

// ========================================
// DOM ELEMENTS
// ========================================

const homeScreen = document.getElementById("home-screen");
const gameScreen = document.getElementById("game-screen");

const playerNameInput = document.getElementById("player-name");
const roomCodeInput = document.getElementById("room-code-input");

const createRoomBtn = document.getElementById("create-room-btn");
const joinRoomBtn = document.getElementById("join-room-btn");
const copyRoomBtn = document.getElementById("copy-room-btn");
const shareLinkBtn = document.getElementById("share-link-btn");
const leaveRoomBtn = document.getElementById("leave-room-btn");

const playerXCard = document.getElementById("player-x-card");
const playerOCard = document.getElementById("player-o-card");

const playerXName = document.getElementById("player-x-name");
const playerOName = document.getElementById("player-o-name");

const playerXStatus = document.getElementById("player-x-status");
const playerOStatus = document.getElementById("player-o-status");

const playerXScore = document.getElementById("player-x-score");
const playerOScore = document.getElementById("player-o-score");

const roomCodeDisplay = document.getElementById("room-code-display");
const gameStatus = document.getElementById("game-status");
const roundNumber = document.getElementById("round-number");

const gameBoard = document.getElementById("game-board");
const boardCells = document.querySelectorAll(".board-cell");

const resultPanel = document.getElementById("result-panel");
const resultTitle = document.getElementById("result-title");
const resultMessage = document.getElementById("result-message");

const nextRoundBtn = document.getElementById("next-round-btn");
const resetRoundBtn = document.getElementById("reset-round-btn");

const copyRoomCodeBtn = document.getElementById("copy-room-code-btn");

const homeMessage = document.getElementById("home-message");
const gameMessage = document.getElementById("game-message");

// ========================================
// GAME VARIABLES
// ========================================

let currentUser = null;
let currentRoomId = null;
let currentSymbol = null;

let unsubscribeRoom = null;
let busy = false;

let currentRoomData = null;

const winningPatterns = [
    [0, 1, 2],
    [3, 4, 5],
    [6, 7, 8],
    [0, 3, 6],
    [1, 4, 7],
    [2, 5, 8],
    [0, 4, 8],
    [2, 4, 6]
];

// ========================================
// HELPER FUNCTIONS
// ========================================

function getPlayerName() {
    return (
        playerNameInput.value.trim().slice(0, 20) ||
        "Player"
    );
}

function generateRoomCode() {
    const characters = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";

    let code = "";

    for (let i = 0; i < 6; i++) {
        code += characters.charAt(
            Math.floor(Math.random() * characters.length)
        );
    }

    return code;
}

function showHomeMessage(message, isError = false) {
    homeMessage.textContent = message;
    homeMessage.style.color = isError ? "#ff5577" : "#00f5e9";
}

function showGameMessage(message, isError = false) {
    gameMessage.textContent = message;
    gameMessage.style.color = isError ? "#ff5577" : "#00f5e9";
}

function showHomeScreen() {
    homeScreen.classList.remove("hidden");
    gameScreen.classList.add("hidden");
}

function showGameScreen() {
    homeScreen.classList.add("hidden");
    gameScreen.classList.remove("hidden");
}

function getPlayerSymbol(room, uid) {
    if (room?.players?.X?.uid === uid) return "X";
    if (room?.players?.O?.uid === uid) return "O";

    return null;
}

function isPlayerOnline(room, symbol) {
    const player = room?.players?.[symbol];

    if (!player) return false;

    return Boolean(room?.presence?.[player.uid]);
}

function getWinningPattern(board) {
    for (const pattern of winningPatterns) {
        const [a, b, c] = pattern;

        if (
            board[a] &&
            board[a] === board[b] &&
            board[a] === board[c]
        ) {
            return pattern;
        }
    }

    return null;
}

function getRoomReference(roomId = currentRoomId) {
    return ref(db, `rooms/${roomId}`);
}

// ========================================
// FIREBASE PRESENCE
// ========================================

async function registerPresence(roomId, uid) {
    const presenceRef = ref(
        db,
        `rooms/${roomId}/presence/${uid}`
    );

    // Remove the player's presence automatically
    // when their connection to Firebase is lost.
    await onDisconnect(presenceRef).remove();

    // Mark player as online.
    await set(presenceRef, {
        connected: true,
        lastSeen: Date.now()
    });
}

// ========================================
// CREATE ROOM
// ========================================

async function createRoom() {
    if (busy) return;

    busy = true;
    createRoomBtn.disabled = true;

    try {
        showHomeMessage("Creating your room...");

        currentUser = await loginUser();

        const roomId = generateRoomCode();
        const roomRef = getRoomReference(roomId);

        const roomData = {
            status: "waiting",

            createdAt: Date.now(),

            players: {
                X: {
                    uid: currentUser.uid,
                    name: getPlayerName()
                },
                O: null
            },

            presence: {
                [currentUser.uid]: {
                    connected: true,
                    lastSeen: Date.now()
                }
            },

            board: ["", "", "", "", "", "", "", "", ""],

            turn: "X",

            round: 1,

            scores: {
                X: 0,
                O: 0
            },

            result: null
        };

        const result = await runTransaction(
            roomRef,
            currentData => {
                if (currentData !== null) return;

                return roomData;
            }
        );

        if (!result.committed) {
            throw new Error("Room code collision. Please try again.");
        }

        await registerPresence(roomId, currentUser.uid);
        
        currentRoomId = roomId;
        currentSymbol = "X";

        listenToRoom();

        showGameScreen();

    } catch (error) {
        console.error("Create room error:", error);

        showHomeMessage(
            "Unable to create room. Check your Firebase connection.",
            true
        );

    } finally {
        busy = false;
        createRoomBtn.disabled = false;
    }
}

// ========================================
// JOIN ROOM
// ========================================

async function joinRoom(roomId) {
    if (busy) return;

    roomId = roomId.trim().toUpperCase();

    if (!roomId) {
        showHomeMessage("Please enter a room code.", true);
        return;
    }

    if (!/^[A-Z0-9]{6}$/.test(roomId)) {
        showHomeMessage("Enter a valid 6-character room code.", true);
        return;
    }

    busy = true;
    joinRoomBtn.disabled = true;

    try {
        showHomeMessage("Joining room...");

        currentUser = await loginUser();

        const roomRef = getRoomReference(roomId);

        const roomSnapshot = await get(roomRef);

        if (!roomSnapshot.exists()) {
            throw new Error("Room not found. Check the room code.");
        }

        await registerPresence(roomId, currentUser.uid);

        const transactionResult = await runTransaction(
            roomRef,
            room => {
                if (!room || !room.players) return;

                // Already a member of this room.
                if (
                    room.players.X?.uid === currentUser.uid ||
                    room.players.O?.uid === currentUser.uid
                ) {
                    return room;
                }

                const xOnline = Boolean(
                    room.players.X &&
                    room.presence?.[room.players.X.uid]
                );

                const oOnline = Boolean(
                    room.players.O &&
                    room.presence?.[room.players.O.uid]
                );

                // Take the first vacant or disconnected seat.
                let symbol = null;

                if (!room.players.X || !xOnline) {
                    symbol = "X";
                } else if (!room.players.O || !oOnline) {
                    symbol = "O";
                }

                // Both seats are occupied.
                if (!symbol) return;

                room.players[symbol] = {
                    uid: currentUser.uid,
                    name: getPlayerName()
                };

                if (!room.presence) {
                    room.presence = {};
                }

                room.presence[currentUser.uid] = {
                    connected: true,
                    lastSeen: Date.now()
                };

                room.status = "playing";

                return room;
            }
        );

        if (!transactionResult.committed) {
            throw new Error(
                "This room is unavailable or already has two players."
            );
        }

        const updatedRoom = transactionResult.snapshot.val();

        currentRoomId = roomId;
        currentSymbol = getPlayerSymbol(
            updatedRoom,
            currentUser.uid
        );

        if (!currentSymbol) {
            throw new Error("Unable to join this room.");
        }

        listenToRoom();

        showGameScreen();

    } catch (error) {
        console.error("Join room error:", error);

        // Remove temporary presence if joining failed.
        if (currentUser && roomId) {
            try {
                await remove(
                    ref(
                        db,
                        `rooms/${roomId}/presence/${currentUser.uid}`
                    )
                );
            } catch (cleanupError) {
                console.error(cleanupError);
            }
        }

        showHomeMessage(
            error.message || "Unable to join room.",
            true
        );

    } finally {
        busy = false;
        joinRoomBtn.disabled = false;
    }
}

// ========================================
// LISTEN TO ROOM IN REAL TIME
// ========================================

function listenToRoom() {
    if (unsubscribeRoom) {
        unsubscribeRoom();
    }

    const roomRef = getRoomReference();

    unsubscribeRoom = onValue(
        roomRef,
        snapshot => {
            if (!snapshot.exists()) {
                showGameMessage("This room no longer exists.", true);
                return;
            }

            const room = snapshot.val();

            currentRoomData = room;

            currentSymbol = getPlayerSymbol(
                room,
                currentUser.uid
            );

            renderGame(room);
        },
        error => {
            console.error("Room listener error:", error);
            showGameMessage("Connection problem. Please refresh.", true);
        }
    );
}

// ========================================
// RENDER GAME
// ========================================

function renderGame(room) {
    roomCodeDisplay.textContent = currentRoomId;

    const xPlayer = room.players?.X;
    const oPlayer = room.players?.O;

    const xOnline = isPlayerOnline(room, "X");
    const oOnline = isPlayerOnline(room, "O");

    playerXName.textContent = xPlayer?.name || "Waiting...";
    playerOName.textContent = oPlayer?.name || "Waiting...";

    playerXStatus.textContent = xPlayer
        ? (xOnline ? "Online" : "Disconnected")
        : "Waiting for player";

    playerOStatus.textContent = oPlayer
        ? (oOnline ? "Online" : "Disconnected")
        : "Waiting for player";

    playerXScore.textContent = room.scores?.X ?? 0;
    playerOScore.textContent = room.scores?.O ?? 0;

    roundNumber.textContent = room.round || 1;

    playerXCard.classList.toggle(
        "active-player",
        room.turn === "X" &&
        xOnline &&
        oOnline &&
        !room.result
    );

    playerOCard.classList.toggle(
        "active-player",
        room.turn === "O" &&
        xOnline &&
        oOnline &&
        !room.result
    );

    // Render board.
    const board = room.board || Array(9).fill("");

    boardCells.forEach((cell, index) => {
        const mark = board[index] || "";

        cell.textContent = mark;

        cell.classList.toggle("mark-x", mark === "X");
        cell.classList.toggle("mark-o", mark === "O");

        cell.classList.remove("winning-cell");

        const gameReady = xOnline && oOnline;

        cell.disabled = Boolean(
            mark ||
            room.result ||
            !gameReady ||
            room.turn !== currentSymbol ||
            !currentSymbol
        );
    });

    // Display game status.
    if (!xOnline || !oOnline) {
        gameStatus.textContent = "Waiting for another player...";
    } else if (room.result) {
        gameStatus.textContent = "Round finished!";
    } else if (room.turn === currentSymbol) {
        gameStatus.textContent = "Your turn!";
    } else {
        gameStatus.textContent = `Waiting for ${room.turn}...`;
    }

    // Display result.
    if (room.result) {
        resultPanel.classList.remove("hidden");

        if (room.result.winner === "draw") {
            resultTitle.textContent = "It's a Draw!";
            resultMessage.textContent = "Nobody wins this round.";
        } else {
            resultTitle.textContent =
                `${room.result.winner} Wins!`;

            const winnerName =
                room.players?.[room.result.winner]?.name || "Player";

            resultMessage.textContent =
                `${winnerName} won this round!`;
        }

        if (room.result.winningPattern) {
            room.result.winningPattern.forEach(index => {
                boardCells[index].classList.add("winning-cell");
            });
        }

    } else {
        resultPanel.classList.add("hidden");
    }

    nextRoundBtn.disabled = !room.result || !xOnline || !oOnline;
    resetRoundBtn.disabled = !room.result || !xOnline || !oOnline;

    // Display connection message.
    if (!xOnline || !oOnline) {
        showGameMessage("Another player is needed to continue.");
    } else {
        showGameMessage("");
    }
}

// ========================================
// MAKE A MOVE
// ========================================

async function makeMove(index) {
    if (!currentRoomId || !currentSymbol || busy) return;

    busy = true;

    try {
        const roomRef = getRoomReference();

        const result = await runTransaction(
            roomRef,
            room => {
                if (!room || !room.players) return;

                const symbol = getPlayerSymbol(
                    room,
                    currentUser.uid
                );

                if (!symbol) return;

                if (
                    !room.presence?.[room.players.X?.uid] ||
                    !room.presence?.[room.players.O?.uid]
                ) return;

                if (room.result) return;

                if (room.turn !== symbol) return;

                if (room.board[index] !== "") return;

                room.board[index] = symbol;

                const winningPattern = getWinningPattern(
                    room.board
                );

                if (winningPattern) {
                    room.result = {
                        winner: symbol,
                        winningPattern
                    };

                    room.scores[symbol] =
                        (room.scores[symbol] || 0) + 1;

                } else if (room.board.every(cell => cell !== "")) {
                    room.result = {
                        winner: "draw",
                        winningPattern: null
                    };

                } else {
                    room.turn = symbol === "X" ? "O" : "X";
                }

                return room;
            }
        );

        if (!result.committed) {
            showGameMessage("Move not accepted. Please try again.", true);
        }

    } catch (error) {
        console.error("Move error:", error);
        showGameMessage("Unable to make your move.", true);

    } finally {
        busy = false;
    }
}

// ========================================
// NEXT ROUND / RESET ROUND
// ========================================

async function startNewRound(incrementRound = true) {
    if (!currentRoomId || busy) return;

    busy = true;

    try {
        const roomRef = getRoomReference();

        await runTransaction(
            roomRef,
            room => {
                if (!room || !room.result) return;

                const symbol = getPlayerSymbol(
                    room,
                    currentUser.uid
                );

                if (!symbol) return;

                if (
                    !room.presence?.[room.players.X?.uid] ||
                    !room.presence?.[room.players.O?.uid]
                ) return;

                room.board = ["", "", "", "", "", "", "", "", ""];

                room.turn = "X";

                room.result = null;

                if (incrementRound) {
                    room.round = (room.round || 1) + 1;
                }

                return room;
            }
        );

    } catch (error) {
        console.error("New round error:", error);
        showGameMessage("Unable to start the next round.", true);

    } finally {
        busy = false;
    }
}

// ========================================
// LEAVE ROOM
// ========================================

async function leaveRoom() {
    if (!currentRoomId || !currentUser || busy) return;

    busy = true;

    const roomId = currentRoomId;
    const uid = currentUser.uid;

    try {
        const roomRef = getRoomReference(roomId);

        await runTransaction(
            roomRef,
            room => {
                if (!room) return;

                const symbol = getPlayerSymbol(room, uid);

                if (!symbol) return room;

                room.players[symbol] = null;

                if (room.presence) {
                    delete room.presence[uid];
                }

                room.status = "waiting";

                room.board = ["", "", "", "", "", "", "", "", ""];

                room.turn = "X";

                room.result = null;

                return room;
            }
        );

        if (unsubscribeRoom) {
            unsubscribeRoom();
            unsubscribeRoom = null;
        }

        currentRoomId = null;
        currentSymbol = null;
        currentRoomData = null;

        showHomeScreen();

        showHomeMessage("You left the room.");

    } catch (error) {
        console.error("Leave room error:", error);
        showGameMessage("Unable to leave room.", true);

    } finally {
        busy = false;
    }
}

// ========================================
// COPY ROOM CODE
// ========================================

async function copyRoomCode() {
    if (!currentRoomId) return;

    try {
        await navigator.clipboard.writeText(currentRoomId);
        showGameMessage("Room code copied!");
    } catch (error) {
        showGameMessage("Unable to copy room code.", true);
    }
}

// ========================================
// SHARE ROOM LINK
// ========================================

async function shareRoomLink() {
    if (!currentRoomId) return;

    const url = new URL(window.location.href);

    url.searchParams.set("room", currentRoomId);

    try {
        if (navigator.share) {
            await navigator.share({
                title: "Join my Tic-Tac-Toe game",
                text: "Let's play Tic-Tac-Toe together!",
                url: url.toString()
            });
        } else {
            await navigator.clipboard.writeText(url.toString());

            showGameMessage("Invite link copied!");
        }

    } catch (error) {
        if (error.name !== "AbortError") {
            console.error("Share error:", error);
            showGameMessage("Unable to share the room link.", true);
        }
    }
}

// ========================================
// BUTTON EVENT LISTENERS
// ========================================

createRoomBtn.addEventListener("click", createRoom);

joinRoomBtn.addEventListener("click", () => {
    joinRoom(roomCodeInput.value);
});

roomCodeInput.addEventListener("keydown", event => {
    if (event.key === "Enter") {
        joinRoom(roomCodeInput.value);
    }
});

copyRoomBtn.addEventListener("click", copyRoomCode);

copyRoomCodeBtn.addEventListener("click", copyRoomCode);

shareLinkBtn.addEventListener("click", shareRoomLink);

leaveRoomBtn.addEventListener("click", leaveRoom);

nextRoundBtn.addEventListener("click", () => {
    startNewRound(true);
});

resetRoundBtn.addEventListener("click", () => {
    startNewRound(false);
});

// ========================================
// BOARD EVENT LISTENERS
// ========================================

boardCells.forEach((cell, index) => {
    cell.addEventListener("click", () => {
        makeMove(index);
    });
});

// ========================================
// INITIALIZE APPLICATION
// ========================================

async function initializeApp() {
    try {
        currentUser = await loginUser();

        // If someone opens an invitation link,
        // automatically fill in its room code.
        const url = new URL(window.location.href);

        const invitedRoom = url.searchParams.get("room");

        if (invitedRoom) {
            roomCodeInput.value = invitedRoom.toUpperCase();

            showHomeMessage(
                "Invitation detected! Enter your name and join the room."
            );
        }

    } catch (error) {
        console.error("Application initialization error:", error);

        showHomeMessage(
            "Firebase connection failed. Please check your configuration.",
            true
        );
    }
}

initializeApp();
