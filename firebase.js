import { initializeApp } from 'https://www.gstatic.com/firebasejs/10.14.1/firebase-app.js';
import {
  getDatabase,
  ref,
  get,
  set,
  update,
  onValue,
  runTransaction,
  onDisconnect,
} from 'https://www.gstatic.com/firebasejs/10.14.1/firebase-database.js';

const firebaseConfig = {
  apiKey: "AIzaSyDSiuKmSW6yzUeOK6hVhMdo50N553qoiHQ",
  authDomain: "tictactoe-multiplayer-mandeep.firebaseapp.com",
  databaseURL: "https://tictactoe-multiplayer-mandeep-default-rtdb.asia-southeast1.firebasedatabase.app",
  projectId: "tictactoe-multiplayer-mandeep",
  storageBucket: "tictactoe-multiplayer-mandeep.firebasestorage.app",
  messagingSenderId: "1057348740940",
  appId: "1:1057348740940:web:b641efb19fc5068c07d1e9",
  measurementId: "G-9K7E3GF391"
};

export const isFirebaseConfigured =
  Boolean(firebaseConfig.apiKey) &&
  Boolean(firebaseConfig.projectId) &&
  Boolean(firebaseConfig.databaseURL) &&
  !firebaseConfig.apiKey.includes('YOUR_') &&
  !firebaseConfig.projectId.includes('YOUR_') &&
  !firebaseConfig.databaseURL.includes('YOUR_');

let db = null;
if (isFirebaseConfigured) {
  const app = initializeApp(firebaseConfig);
  db = getDatabase(app);
}

export { db, ref, get, set, update, onValue, runTransaction, onDisconnect };