/**
 * @file cloudSync.js
 * @description Sincronización multiplataforma en la nube (Firebase Auth: Google, Facebook, Email + Emparejamiento TV 6 dígitos + Cloud Firestore).
 * Mantiene funcionamiento 100% offline-first si Firebase no ha sido configurado aún.
 */
(function () {
  const FB_CONFIG_STORAGE = 'cancionero_firebase_config_v1';
  const AUTH_HELPER_BASE = 'https://elizharleongallegos-star.github.io/cancionero-tv/auth-bridge.html';
  const TV_SESSION_STORAGE = 'cancionero_tv_paired_code_v1';

  const mgr = {
    initialized: false,
    sdkLoaded: false,
    sdkPromise: null,
    app: null,
    auth: null,
    db: null,
    user: null,
    unsubMarks: null,
    unsubEdits: null,
    unsubTvPairing: null,
    unsubTvMarks: null,
    activeTvCode: '',
    isTvMode: /tv\.html/i.test(location.pathname) || !!document.getElementById('tv-song-list'),
    syncDebounce: null,
    statusText: 'Desconectado (Solo local)',
    onStateChange: null
  };

  const DEFAULT_FIREBASE_CONFIG = {
    apiKey: "AIzaSyB6dBLSolqDmZvrrzv7lK55BOjhNg0moF0",
    authDomain: "cancionero-movil.firebaseapp.com",
    projectId: "cancionero-movil",
    storageBucket: "cancionero-movil.firebasestorage.app",
    messagingSenderId: "577842464807",
    appId: "1:577842464807:web:9ba40f15ae9ceccd486602",
    measurementId: "G-HTNY787LZB"
  };
  if (!window.CANCIONERO_FIREBASE_CONFIG || !window.CANCIONERO_FIREBASE_CONFIG.apiKey) {
    window.CANCIONERO_FIREBASE_CONFIG = DEFAULT_FIREBASE_CONFIG;
  }

  function getFirebaseConfig() {
    if (window.CANCIONERO_FIREBASE_CONFIG && window.CANCIONERO_FIREBASE_CONFIG.apiKey) {
      return window.CANCIONERO_FIREBASE_CONFIG;
    }
    try {
      const raw = localStorage.getItem(FB_CONFIG_STORAGE);
      if (raw) {
        const parsed = JSON.parse(raw);
        if (parsed && parsed.apiKey && parsed.projectId) return parsed;
      }
    } catch (_) {}
    return DEFAULT_FIREBASE_CONFIG;
  }

  function saveFirebaseConfig(cfgObj) {
    if (!cfgObj || !cfgObj.apiKey || !cfgObj.projectId) {
      throw new Error('La configuración debe incluir apiKey y projectId.');
    }
    localStorage.setItem(FB_CONFIG_STORAGE, JSON.stringify(cfgObj));
    mgr.initialized = false;
    mgr.app = null;
    mgr.auth = null;
    mgr.db = null;
    return initIfConfigured();
  }

  function loadScriptOnce(src) {
    return new Promise((resolve, reject) => {
      const existing = document.querySelector(`script[src="${src}"]`);
      if (existing) {
        if (existing.dataset.loaded === '1') return resolve();
        existing.addEventListener('load', resolve, { once: true });
        existing.addEventListener('error', reject, { once: true });
        return;
      }
      const s = document.createElement('script');
      s.src = src;
      s.async = true;
      s.onload = () => { s.dataset.loaded = '1'; resolve(); };
      s.onerror = () => reject(new Error('No se pudo cargar SDK de Firebase (sin conexión)'));
      document.head.appendChild(s);
    });
  }

  async function ensureFirebaseSdk() {
    if (window.firebase && window.firebase.auth && window.firebase.firestore) {
      mgr.sdkLoaded = true;
      return true;
    }
    if (mgr.sdkPromise) return mgr.sdkPromise;
    const BASE = 'https://www.gstatic.com/firebasejs/10.14.1';
    mgr.sdkPromise = (async () => {
      await loadScriptOnce(`${BASE}/firebase-app-compat.js`);
      await loadScriptOnce(`${BASE}/firebase-auth-compat.js`);
      await loadScriptOnce(`${BASE}/firebase-firestore-compat.js`);
      mgr.sdkLoaded = true;
      return true;
    })();
    return mgr.sdkPromise;
  }

  function notifyUI() {
    updateAccountButtonBadges();
    if (typeof mgr.onStateChange === 'function') {
      try { mgr.onStateChange(getPublicStatus()); } catch (_) {}
    }
  }

  function getPublicStatus() {
    const cfg = getFirebaseConfig();
    return {
      configured: !!cfg,
      signedIn: !!(mgr.user && !mgr.user.isAnonymous),
      anonymousTv: !!(mgr.user && mgr.user.isAnonymous),
      uid: mgr.user ? mgr.user.uid : '',
      displayName: mgr.user ? (mgr.user.displayName || mgr.user.email || 'Usuario') : '',
      email: (mgr.user && mgr.user.email) || '',
      photoURL: (mgr.user && mgr.user.photoURL) || '',
      tvCode: mgr.activeTvCode || '',
      statusText: mgr.statusText
    };
  }

  function updateAccountButtonBadges() {
    const mobileBtn = document.getElementById('btn-top-account');
    const mobileLbl = document.getElementById('top-account-label');
    const tvBtn = document.getElementById('btn-tv-account');
    const signed = !!(mgr.user && !mgr.user.isAnonymous);
    if (mobileBtn) {
      mobileBtn.classList.toggle('cloud-connected', signed);
      if (mobileLbl) {
        mobileLbl.textContent = signed ? (mgr.user.displayName || mgr.user.email || 'Cuenta').split(' ')[0].slice(0, 10) : 'Cuenta';
      }
    }
    if (tvBtn) {
      tvBtn.classList.toggle('cloud-connected', signed || !!mgr.activeTvCode);
      tvBtn.textContent = signed
        ? `☁️ ${(mgr.user.displayName || mgr.user.email || 'Conectado').split(' ')[0].slice(0, 10)}`
        : (mgr.activeTvCode ? `📺 TV Vinculada (${mgr.activeTvCode})` : '☁️ Conectar');
    }
  }

  function readLocalSnapshot() {
    let marks = {};
    try {
      const mKey = mgr.isTvMode ? 'cancionero_tv_song_marks_v1' : 'cancionero_song_marks_v1';
      const rawM = localStorage.getItem(mKey) || localStorage.getItem('cancionero_song_marks_v1') || localStorage.getItem('cancionero_tv_song_marks_v1');
      if (rawM) marks = JSON.parse(rawM);
    } catch (_) {}

    let customOverrides = {};
    try {
      const rawC = localStorage.getItem('cancionero_custom_overrides');
      if (rawC) customOverrides = JSON.parse(rawC);
    } catch (_) {}

    const savedEdits = {};
    try {
      for (let i = 0; i < localStorage.length; i++) {
        const k = localStorage.key(i);
        if (k && k.startsWith('song_saved_')) {
          savedEdits[k] = localStorage.getItem(k);
        }
      }
    } catch (_) {}

    return { marks, customOverrides, savedEdits };
  }

  function mergeMarksIntoLocal(remoteMarks) {
    if (!remoteMarks || typeof remoteMarks !== 'object') return false;
    const mKey = mgr.isTvMode ? 'cancionero_tv_song_marks_v1' : 'cancionero_song_marks_v1';
    let localM = {};
    try { localM = JSON.parse(localStorage.getItem(mKey) || '{}'); } catch (_) {}

    let changed = false;
    const next = { ...localM };
    for (const [songId, rm] of Object.entries(remoteMarks)) {
      if (!rm || typeof rm !== 'object') continue;
      const lm = next[songId] || null;
      const remoteTs = Number(rm.updatedAt) || 0;
      const localTs = lm ? (Number(lm.updatedAt) || 0) : -1;
      // Si el cambio local (ej. quitar marca o editar comentario) es más reciente, NO sobrescribirlo con datos antiguos de la nube
      if (lm && localTs > remoteTs) continue;
      const merged = {
        fav: Boolean(rm.fav),
        badChord: Boolean(rm.badChord),
        badLyric: Boolean(rm.badLyric),
        badSync: Boolean(rm.badSync),
        badTab: Boolean(rm.badTab),
        note: typeof rm.note === 'string' ? rm.note : (lm && typeof lm.note === 'string' ? lm.note : ''),
        updatedAt: Math.max(remoteTs, localTs > 0 ? localTs : 0)
      };
      if (!lm || JSON.stringify(lm) !== JSON.stringify(merged)) {
        next[songId] = merged;
        changed = true;
      }
    }
    if (changed) {
      localStorage.setItem(mKey, JSON.stringify(next));
      if (typeof window.onCloudMarksUpdated === 'function') {
        try { window.onCloudMarksUpdated(next); } catch (_) {}
      }
    }
    return changed;
  }

  function mergeEditsIntoLocal(remoteEdits) {
    if (!remoteEdits || typeof remoteEdits !== 'object') return false;
    let changed = false;
    if (remoteEdits.customOverrides && typeof remoteEdits.customOverrides === 'object') {
      let curCustom = {};
      try { curCustom = JSON.parse(localStorage.getItem('cancionero_custom_overrides') || '{}'); } catch (_) {}
      const merged = { ...curCustom, ...remoteEdits.customOverrides };
      if (JSON.stringify(curCustom) !== JSON.stringify(merged)) {
        localStorage.setItem('cancionero_custom_overrides', JSON.stringify(merged));
        changed = true;
      }
    }
    if (remoteEdits.savedEdits && typeof remoteEdits.savedEdits === 'object') {
      for (const [k, rawVal] of Object.entries(remoteEdits.savedEdits)) {
        if (k.startsWith('song_saved_') && typeof rawVal === 'string') {
          if (localStorage.getItem(k) !== rawVal) {
            localStorage.setItem(k, rawVal);
            changed = true;
          }
        }
      }
    }
    if (changed && typeof window.onCloudEditsUpdated === 'function') {
      try { window.onCloudEditsUpdated(); } catch (_) {}
    }
    return changed;
  }

  function stopListeners() {
    if (mgr.unsubMarks) { try { mgr.unsubMarks(); } catch (_) {} mgr.unsubMarks = null; }
    if (mgr.unsubEdits) { try { mgr.unsubEdits(); } catch (_) {} mgr.unsubEdits = null; }
    if (mgr.unsubTvMarks) { try { mgr.unsubTvMarks(); } catch (_) {} mgr.unsubTvMarks = null; }
    if (mgr.unsubTvPairing) { try { mgr.unsubTvPairing(); } catch (_) {} mgr.unsubTvPairing = null; }
  }

  function attachUserSyncListeners(user) {
    stopListeners();
    if (!user || user.isAnonymous || !mgr.db) return;

    const uid = user.uid;
    const userRef = mgr.db.collection('users').doc(uid);
    userRef.set({
      displayName: user.displayName || '',
      email: user.email || '',
      photoURL: user.photoURL || '',
      updatedAt: Date.now()
    }, { merge: true }).catch(() => {});

    mgr.unsubMarks = userRef.collection('sync').doc('marks').onSnapshot((doc) => {
      if (doc.exists && doc.data() && doc.data().items) {
        mergeMarksIntoLocal(doc.data().items);
      } else {
        pushLocalToCloud();
      }
    });

    mgr.unsubEdits = userRef.collection('sync').doc('edits').onSnapshot((doc) => {
      if (doc.exists && doc.data() && (doc.data().data || doc.data().payload)) {
        try {
          const raw = doc.data().data || doc.data().payload;
          const parsed = typeof raw === 'string' ? JSON.parse(raw) : raw;
          mergeEditsIntoLocal(parsed);
        } catch (_) {}
      } else {
        pushLocalToCloud();
      }
    });

    mgr.statusText = `Conectado como ${user.email || user.displayName || 'Usuario'}`;
    notifyUI();
  }

  async function initIfConfigured() {
    const cfg = getFirebaseConfig();
    if (!cfg) {
      mgr.statusText = 'Nube pendiente de configuración Firebase';
      notifyUI();
      return false;
    }
    if (mgr.initialized && mgr.auth) return true;
    try {
      await ensureFirebaseSdk();
      mgr.app = window.firebase.apps && window.firebase.apps.length
        ? window.firebase.apps[0]
        : window.firebase.initializeApp(cfg);
      mgr.auth = window.firebase.auth();
      mgr.db = window.firebase.firestore();
      try {
        await mgr.db.enablePersistence({ synchronizeTabs: true });
      } catch (_) {}

      mgr.auth.onAuthStateChanged((user) => {
        mgr.user = user || null;
        if (user && !user.isAnonymous) {
          attachUserSyncListeners(user);
        } else if (!user) {
          stopListeners();
          mgr.statusText = 'Desconectado';
          notifyUI();
        }
      });

      mgr.initialized = true;
      notifyUI();
      return true;
    } catch (e) {
      mgr.statusText = 'Sin conexión para nube (' + (e.message || 'offline') + ')';
      notifyUI();
      return false;
    }
  }

  function schedulePush() {
    if (!mgr.initialized || !mgr.db || !mgr.user) return;
    if (mgr.syncDebounce) clearTimeout(mgr.syncDebounce);
    mgr.syncDebounce = setTimeout(() => { pushLocalToCloud(); }, 700);
  }

  async function pushLocalToCloud() {
    if (!mgr.initialized || !mgr.db || !mgr.user) return false;
    const snap = readLocalSnapshot();
    const deviceTag = mgr.isTvMode ? 'tv' : (window.AndroidBridge ? 'android' : 'web');

    try {
      if (!mgr.user.isAnonymous) {
        const ref = mgr.db.collection('users').doc(mgr.user.uid).collection('sync');
        await ref.doc('marks').set({
          items: snap.marks,
          updatedAt: Date.now(),
          updatedBy: deviceTag
        }, { merge: true });
        await ref.doc('edits').set({
          data: JSON.stringify({ customOverrides: snap.customOverrides, savedEdits: snap.savedEdits }),
          updatedAt: Date.now(),
          updatedBy: deviceTag
        }, { merge: true });
      }

      const pairedCode = mgr.activeTvCode || localStorage.getItem(TV_SESSION_STORAGE) || '';
      if (pairedCode) {
        const tvRef = mgr.db.collection('tvSessions').doc(pairedCode).collection('docs');
        await tvRef.doc('marks').set({
          payload: JSON.stringify(snap.marks),
          updatedAt: Date.now(),
          updatedBy: deviceTag
        }, { merge: true });
        await tvRef.doc('edits').set({
          payload: JSON.stringify({ customOverrides: snap.customOverrides, savedEdits: snap.savedEdits }),
          updatedAt: Date.now(),
          updatedBy: deviceTag
        }, { merge: true });
      }
      return true;
    } catch (e) {
      return false;
    }
  }

  function translateAuthErrorEs(e) {
    const code = String((e && e.code) || '');
    if (code === 'auth/account-exists-with-different-credential') {
      return 'Tu correo ya existe con otro proveedor (Google). Inicia sesión con Google una vez para vincular ambas cuentas.';
    }
    if (code === 'auth/invalid-credential' || code === 'auth/wrong-password') return 'Correo o contraseña incorrectos.';
    if (code === 'auth/user-not-found') return 'No existe una cuenta con ese correo.';
    if (code === 'auth/email-already-in-use') return 'Ese correo ya está registrado. Toca "Entrar".';
    if (code === 'auth/popup-closed-by-user') return 'Se cerró la ventana antes de completar el acceso.';
    if (code === 'auth/network-request-failed') return 'Sin conexión a internet para verificar la cuenta.';
    if (code === 'auth/operation-not-allowed') return 'Este proveedor aún no está habilitado en Firebase.';
    return (e && e.message) ? String(e.message) : String(e || 'Error de autenticación');
  }

  function openAccountModalIfPossible() {
    const m = document.getElementById('modal-account');
    if (m) {
      m.classList.add('active');
      m.setAttribute('aria-hidden', 'false');
    }
  }

  async function maybeLinkPendingFacebook(user) {
    try {
      const pendingTok = localStorage.getItem('cancionero_pending_fb_link') || '';
      if (!pendingTok || !user || user.isAnonymous) return false;
      localStorage.removeItem('cancionero_pending_fb_link');
      const fbCred = window.firebase.auth.FacebookAuthProvider.credential(pendingTok);
      await user.linkWithCredential(fbCred);
      mgr.statusText = 'Conectado (Google y Facebook vinculados en tu misma cuenta)';
      notifyUI();
      return true;
    } catch (linkErr) {
      const c = String((linkErr && linkErr.code) || '');
      if (c === 'auth/provider-already-linked' || c === 'auth/credential-already-in-use') {
        mgr.statusText = 'Conectado (Google y Facebook ya vinculados)';
        notifyUI();
        return true;
      }
      return false;
    }
  }

  async function loginWithProvider(providerName) {
    const ok = await initIfConfigured();
    if (!ok) {
      throw new Error('Firebase aún no está disponible sin conexión.');
    }
    if (window.AndroidBridge && typeof window.AndroidBridge.openExternalUrl === 'function') {
      const cfg = encodeURIComponent(JSON.stringify(getFirebaseConfig()));
      const url = `${AUTH_HELPER_BASE}?provider=${encodeURIComponent(providerName)}&cfg=${cfg}&redirect=${encodeURIComponent('cancionero://auth')}`;
      window.AndroidBridge.openExternalUrl(url);
      return { launchedExternalBrowser: true };
    }
    const provider = providerName === 'facebook'
      ? new window.firebase.auth.FacebookAuthProvider()
      : new window.firebase.auth.GoogleAuthProvider();
    if (providerName === 'google') provider.setCustomParameters({ prompt: 'select_account' });
    try {
      if (mgr.auth.currentUser && !mgr.auth.currentUser.isAnonymous && providerName === 'facebook') {
        const linked = await mgr.auth.currentUser.linkWithPopup(provider);
        mgr.user = linked.user;
        mgr.statusText = 'Conectado (Google y Facebook vinculados)';
        notifyUI();
        return { user: linked.user };
      }
      const res = await mgr.auth.signInWithPopup(provider);
      mgr.user = res.user;
      if (providerName === 'google') await maybeLinkPendingFacebook(res.user);
      attachUserSyncListeners(res.user);
      return { user: res.user };
    } catch (e) {
      if (e && e.code === 'auth/account-exists-with-different-credential' && e.credential && providerName === 'facebook') {
        try {
          if (e.credential.accessToken) localStorage.setItem('cancionero_pending_fb_link', e.credential.accessToken);
        } catch (_) {}
      }
      throw new Error(translateAuthErrorEs(e));
    }
  }

  async function loginWithEmail(email, password, isRegister = false) {
    const ok = await initIfConfigured();
    if (!ok) throw new Error('Configura Firebase primero.');
    const cred = isRegister
      ? await mgr.auth.createUserWithEmailAndPassword(email.trim(), password)
      : await mgr.auth.signInWithEmailAndPassword(email.trim(), password);
    mgr.user = cred.user;
    attachUserSyncListeners(cred.user);
    return cred.user;
  }

  async function logout() {
    stopListeners();
    mgr.activeTvCode = '';
    try { localStorage.removeItem(TV_SESSION_STORAGE); } catch (_) {}
    if (mgr.auth) await mgr.auth.signOut();
    mgr.user = null;
    mgr.statusText = 'Sesión cerrada';
    notifyUI();
  }

  function randomCode6() {
    const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
    let out = '';
    for (let i = 0; i < 6; i++) out += chars[Math.floor(Math.random() * chars.length)];
    return out;
  }

  async function startTvPairingSession() {
    const ok = await initIfConfigured();
    if (!ok) throw new Error('Firebase no configurado en TV.');
    if (!mgr.auth.currentUser) {
      await mgr.auth.signInAnonymously();
    }
    const tvUid = mgr.auth.currentUser.uid;
    const code = randomCode6();
    await mgr.db.collection('tvPairings').doc(code).set({
      tvUid,
      status: 'pending',
      createdAt: Date.now(),
      expiresAt: Date.now() + 15 * 60 * 1000,
      deviceLabel: 'Smart TV'
    });
    mgr.activeTvCode = code;
    localStorage.setItem(TV_SESSION_STORAGE, code);

    mgr.unsubTvPairing = mgr.db.collection('tvPairings').doc(code).onSnapshot((doc) => {
      const data = doc.exists ? doc.data() : null;
      if (data && data.status === 'linked') {
        mgr.statusText = `TV vinculada a ${data.linkedName || data.linkedEmail || 'tu cuenta'}`;
        notifyUI();
        subscribeTvSessionDocs(code);
      }
    });
    notifyUI();
    return code;
  }

  function subscribeTvSessionDocs(code) {
    if (!mgr.db || !code) return;
    if (mgr.unsubTvMarks) { try { mgr.unsubTvMarks(); } catch (_) {} }
    mgr.unsubTvMarks = mgr.db.collection('tvSessions').doc(code).collection('docs').doc('marks').onSnapshot((doc) => {
      if (doc.exists && doc.data() && doc.data().payload) {
        try { mergeMarksIntoLocal(JSON.parse(doc.data().payload)); } catch (_) {}
      }
    });
    mgr.db.collection('tvSessions').doc(code).collection('docs').doc('edits').onSnapshot((doc) => {
      if (doc.exists && doc.data() && doc.data().payload) {
        try { mergeEditsIntoLocal(JSON.parse(doc.data().payload)); } catch (_) {}
      }
    });
  }

  async function linkTvByCode(rawCode) {
    const ok = await initIfConfigured();
    if (!ok || !mgr.user || mgr.user.isAnonymous) {
      throw new Error('Inicia sesión primero en el móvil o web antes de vincular la TV.');
    }
    const code = String(rawCode || '').trim().toUpperCase();
    if (!/^[A-Z0-9]{6,8}$/.test(code)) {
      throw new Error('El código de TV debe tener 6 caracteres.');
    }
    const pairRef = mgr.db.collection('tvPairings').doc(code);
    const snapDoc = await pairRef.get();
    if (!snapDoc.exists) throw new Error('Código no encontrado o expirado.');
    const pData = snapDoc.data();
    if (pData.status !== 'pending') throw new Error('Ese código ya fue utilizado.');

    await pairRef.update({
      status: 'linked',
      linkedUid: mgr.user.uid,
      linkedEmail: mgr.user.email || '',
      linkedName: mgr.user.displayName || 'Móvil',
      linkedAt: Date.now()
    });
    mgr.activeTvCode = code;
    localStorage.setItem(TV_SESSION_STORAGE, code);
    await pushLocalToCloud();
    subscribeTvSessionDocs(code);
    notifyUI();
    return true;
  }

  // Deep Link callback desde MainActivity Android cuando vuelve del navegador externo
  window.onNativeAuthCallback = async function (deepUrl) {
    let provider = '';
    let accessToken = '';
    try {
      const u = new URL(String(deepUrl || ''));
      provider = u.searchParams.get('provider') || '';
      const idToken = u.searchParams.get('idToken') || '';
      accessToken = u.searchParams.get('accessToken') || '';
      const ok = await initIfConfigured();
      if (!ok) return;
      let cred = null;
      if (provider === 'facebook' && accessToken) {
        cred = window.firebase.auth.FacebookAuthProvider.credential(accessToken);
      } else if (provider === 'google' && (idToken || accessToken)) {
        cred = window.firebase.auth.GoogleAuthProvider.credential(idToken || null, accessToken || null);
      }
      if (!cred) return;

      // Si ya hay una sesión activa con otro proveedor, vincular directamente
      if (mgr.auth.currentUser && !mgr.auth.currentUser.isAnonymous && provider === 'facebook') {
        try {
          const linked = await mgr.auth.currentUser.linkWithCredential(cred);
          mgr.user = linked.user;
          mgr.statusText = 'Conectado (Google y Facebook vinculados en tu misma cuenta)';
          attachUserSyncListeners(linked.user);
          return;
        } catch (linkErr) {
          const lc = String((linkErr && linkErr.code) || '');
          if (lc === 'auth/provider-already-linked') {
            mgr.statusText = 'Conectado (Facebook ya está vinculado a tu cuenta)';
            notifyUI();
            return;
          }
        }
      }

      const res = await mgr.auth.signInWithCredential(cred);
      mgr.user = res.user;
      if (provider === 'google') {
        await maybeLinkPendingFacebook(res.user);
      }
      attachUserSyncListeners(res.user);
    } catch (e) {
      const code = String((e && e.code) || '');
      if (code === 'auth/account-exists-with-different-credential') {
        if (provider === 'facebook' && accessToken) {
          try { localStorage.setItem('cancionero_pending_fb_link', accessToken); } catch (_) {}
          mgr.statusText = 'Tu correo ya tiene cuenta con Google. Toca "Google" una vez para vincular Facebook a esa misma cuenta.';
        } else {
          mgr.statusText = 'Tu correo ya existe con otro proveedor. Inicia sesión con ese proveedor para vincular ambas cuentas.';
        }
        notifyUI();
        openAccountModalIfPossible();
        return;
      }
      mgr.statusText = 'Error al conectar: ' + translateAuthErrorEs(e);
      notifyUI();
      openAccountModalIfPossible();
    }
  };

  mgr.initIfConfigured = initIfConfigured;
  mgr.getFirebaseConfig = getFirebaseConfig;
  mgr.saveFirebaseConfig = saveFirebaseConfig;
  mgr.getPublicStatus = getPublicStatus;
  mgr.loginWithProvider = loginWithProvider;
  mgr.loginWithEmail = loginWithEmail;
  mgr.logout = logout;
  mgr.pushLocalToCloud = pushLocalToCloud;
  mgr.schedulePush = schedulePush;
  mgr.startTvPairingSession = startTvPairingSession;
  mgr.linkTvByCode = linkTvByCode;

  window.CloudSyncManager = mgr;
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', () => { initIfConfigured(); });
  } else {
    initIfConfigured();
  }
})();
