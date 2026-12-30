/* FilmSpotter main application logic. Loaded by index.html; voice.js extends it. */
// Keep the browser console quiet for everyone except when debugging (add ?debug=1 to the address)
if (!/[?&]debug=1/.test(location.search)) { console.log = function () {}; }

// ---- Safety helpers: everything typed by a person is untrusted ----
function esc(v) {  // HTML-escape text before putting it inside markup
    return String(v == null ? '' : v)
        .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}
function jsArg(v) {  // a value safe to use inside an inline onclick="fn(...)"
    return esc(JSON.stringify(String(v == null ? '' : v)));
}
function safeColor(c, fallback) {  // only real hex colors may reach a style attribute
    return (typeof c === 'string' && /^#[0-9a-fA-F]{3,8}$/.test(c)) ? c : (fallback || '#4c9be8');
}
function slugId(v) {  // Firestore-safe id fragment (no slashes, quotes, etc.)
    return String(v == null ? '' : v).replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 40) || 'user';
}
function csvCell(v) {  // quoted CSV cell; neutralizes spreadsheet formulas (=, +, -, @)
    let t = String(v == null ? '' : v);
    if (/^[=+\-@\t\r]/.test(t)) t = "'" + t;
    return '"' + t.replace(/"/g, '""') + '"';
}
const MAX_NOTE_WORDS = 1000;
function limitNote(text) {  // cap a note at 1000 words
    const words = String(text || '').split(/\s+/).filter(Boolean);
    if (words.length <= MAX_NOTE_WORDS) return { text: String(text || ''), truncated: false };
    return { text: words.slice(0, MAX_NOTE_WORDS).join(' '), truncated: true };
}

const app = {
    fps: 23.976,
    video: null,
    sessionId: null,
    sessionName: '', // Friendly display name
    userName: 'Anonymous',
    updateInterval: null,
    detectedFPS: null,
    activeUsers: [],
    timecodeOffset: 0, // offset in seconds
    driftCalibration: 1.0, // playback stretch factor (1.0 = no correction). Fixes AAC drift.
    calibrationCapturedTime: null, // video time frozen when calibration panel opens
    useDropFrame: false, // drop-frame timecode mode
    currentDepartment: 'music', // Current department for marking
    eventsFilter: 'global', // Current filter for events display
    activeFilters: ['global'], // Array of active department filters
    editingEventId: null, // ID of event being edited
    isHost: false, // Is current user the host
    canMark: true, // Can this user mark events
    canChat: true, // Can this user send chat messages
    canControl: true, // Can this user control playback
    canCopyLink: true, // Can this user copy/share the session link
    autoIterateCues: true, // Auto-alternate Music In/Out + iterate cue names
    cuePrefix: '1m', // Reel/movie prefix, adopted from what the user types
    nextCueNumber: 1, // Next cue number to use
    nextCueIsIn: true, // Whether next music marker is an In (vs Out)
    tcOverlayEnabled: false, // Burn-in style timecode overlay on the video
    watermarkEnabled: false, // Forensic viewer watermark (host-controlled, applies to all)
    allowDecouple: true, // Host setting: may viewers unsync from the group?
    decoupled: false, // This viewer is unsynced (always starts synced)
    watermarkSize: 'medium', // small | medium | large | xlarge (host-controlled)
    watermarkDriftInterval: null, // Interval handle for watermark position drift
    sessionPassword: null, // Session password if set
    allowAllControl: true, // Whether all users can control
    userRole: 'viewer', // current user's role: 'host', 'co-host', 'viewer'
    currentHighlightedEventId: null, // Track currently highlighted event to prevent flashing
    lastHighlightUpdate: 0, // Timestamp of last highlight update for throttling
    followEvents: false, // Whether to auto-scroll to current event
    userColorMap: {}, // Map of username -> color
    nextColorIndex: 0, // Next color to assign
    
    // Firebase configuration
    firebaseConfig: {
        apiKey: "AIzaSyDRuHGzq2Rsno5wN_WAAbRARQy1lfMZq9M",
        authDomain: "filmspotter.firebaseapp.com",
        projectId: "filmspotter",
        storageBucket: "filmspotter.firebasestorage.app",
        messagingSenderId: "357426669445",
        appId: "1:357426669445:web:2bfc11f41263f93b0946ec"
    },
    db: null, // Firestore database reference
    unsubscribeListeners: [], // Store listener unsubscribe functions
    listenersAllowed: false, // true once we have joined (registered as a participant)
    participantHeartbeat: null, // Interval for participant heartbeat
    frameSyncTimeout: null, // Timeout for debouncing frame nudge sync
    myParticipantId: null, // This user's participant ID
    lastParticipantCount: -1, // Track last count (-1 means never set, forces first update)
    participantUpdateCount: 0, // Count how many times we've updated
    
    // Department configuration
    departments: {
        // Global: notes for everyone. Visible under every department filter.
        global: {
            name: 'Global',
            color: '#4c9be8',
            markers: [
                { value: 'note', label: 'Note', color: '#4c9be8' }
            ]
        },
        music: {
            name: 'Music',
            color: '#ffcc00', // Yellow/Gold
            markers: [
                { value: 'music-in', label: 'Music In', color: '#ffcc00' },
                { value: 'music-out', label: 'Music Out', color: '#ff9900' },
                { value: 'hit-point', label: 'Hit Point', color: '#ffeb3b' },
                { value: 'song-in', label: 'Song In', color: '#ffd700' },
                { value: 'song-out', label: 'Song Out', color: '#ffb300' },
                { value: 'audio-ref', label: 'Audio Reference', color: '#ffe066' }
            ]
        },
        sound: {
            name: 'Sound',
            color: '#00ccff', // Blue/Cyan
            markers: [
                { value: 'music-in', label: 'Music In', color: '#00ccff' },
                { value: 'music-out', label: 'Music Out', color: '#0099cc' },
                { value: 'adr', label: 'ADR', color: '#33d4ff' },
                { value: 'walla', label: 'Walla', color: '#66ddff' },
                { value: 'backgrounds', label: 'Backgrounds', color: '#00b8e6' },
                { value: 'foley', label: 'Foley', color: '#00a3d1' },
                { value: 'clean-up', label: 'Clean Up', color: '#008fb8' }
            ]
        },
        vfx: {
            name: 'VFX',
            color: '#9933ff', // Purple/Magenta
            markers: [
                { value: 'note', label: 'Note', color: '#9933ff' }
            ]
        },
        edit: {
            name: 'Edit',
            color: '#00cc00', // Green
            markers: [
                { value: 'note', label: 'Note', color: '#00cc00' }
            ]
        },
        color: {
            name: 'Color',
            color: '#ff6600', // Orange
            markers: [
                { value: 'note', label: 'Note', color: '#ff6600' }
            ]
        }
    },
    
    // Simple in-memory storage for this demo
    // In production, this would use Firebase or another real-time database
    storage: {
        hitPoints: [],
        chatMessages: []
    },
    
    async init() {
        this.video = document.getElementById('video');
        
        // Local development and the public beta use the separate TEST project (never the live data)
        const onLocal = (location.hostname === 'localhost' || location.hostname === '127.0.0.1');
        if (window.FS_DEV_CONFIG && (onLocal || window.FS_BETA)) {
            this.firebaseConfig = window.FS_DEV_CONFIG;
            this.usingDevDatabase = true;
            const strip = document.querySelector('.site-strip');
            const label = window.FS_BETA ? 'BETA: TEST DATABASE' : 'DEV DATABASE';
            const tip = window.FS_BETA ? 'This beta keeps its own test data, separate from the main site. Sessions here are not on filmspotter.io.' : 'This copy is connected to the filmspotter-dev test database';
            if (strip) strip.insertAdjacentHTML('afterbegin', '<span class="badge-dev" title="' + tip + '">' + label + '</span>');
        }

        // Initialize Firebase
        try {
            firebase.initializeApp(this.firebaseConfig);
            this.db = firebase.firestore();
            console.log('✅ Firebase initialized successfully');
            this.showMessage('✓ Connected to Firebase - real-time sync enabled');
        } catch (error) {
            console.error('❌ Firebase initialization failed:', error);
            this.showMessage('⚠️ Firebase connection failed - using local storage only', true);
        }
        // Accounts: wait (briefly) for our anonymous/Google identity. Never blocks the app if unavailable.
        if (this.db && window.FSAuth) { await FSAuth.ready(); }
        
        // Probe ACTUAL Firestore network connectivity. Ad/tracker blockers
        // (notably Opera's built-in blocker) let the SDK initialize but
        // silently block googleapis.com - the app renders but never syncs.
        this.checkFirebaseConnectivity();
        
        // Firefox audio codec detection: Firefox cannot decode PCM audio in
        // MP4/MOV containers (plays fine in Chrome/Safari but is SILENT in
        // Firefox). mozHasAudio is a Firefox-only API that reports whether
        // a decodable audio track exists.
        this.video.addEventListener('loadeddata', () => {
            if (typeof this.video.mozHasAudio !== 'undefined' && this.video.mozHasAudio === false) {
                this.showMessage('⚠️ Firefox cannot decode this video\'s audio (often PCM audio in MP4). Try Chrome or Safari, or ask for an export with AAC audio.', true);
                console.warn('🔇 Firefox reports no decodable audio track (mozHasAudio=false). Likely PCM-in-MP4 codec issue.');
            }
        });
        
        // Check URL for session parameter
        const urlParams = new URLSearchParams(window.location.search);
        const urlSessionId = urlParams.get('session');
        const resumeId = urlParams.get('mysession');   // set by My sessions -> Open
        
        // If already on the Pro waitlist, don't nag
        // Restore timecode overlay preference
        if (localStorage.getItem('film-spotter-tc-overlay') === '1') {
            this.tcOverlayEnabled = true;
            const tcOv = document.getElementById('tcOverlay');
            const tcBtn = document.getElementById('tcOverlayBtn');
            if (tcOv) tcOv.classList.remove('hidden');
            if (tcBtn) { tcBtn.classList.add('active'); }
        }

        if (localStorage.getItem('film-spotter-pro-waitlist')) {
            this.markWaitlistJoined();
        }
        
        // Determine if this is a guest joining via link
        const isGuest = !!urlSessionId;
        this.isGuestJoin = isGuest; // Persist: guests must NOT write session settings
        
        if (isGuest) {
            // Show guest screen, hide host screen
            document.getElementById('guestJoinScreen').classList.remove('hidden');
            document.getElementById('hostSetupScreen').classList.add('hidden');
            
            // Join session from URL
            this.sessionId = urlSessionId;
            localStorage.setItem('film-spotter-session-id', urlSessionId);
            
            // Load session data and populate guest fields
            if (this.db) {
                await this.loadSessionDataForGuest(urlSessionId);
            }
        } else {
            // Show host screen, hide guest screen
            document.getElementById('guestJoinScreen').classList.add('hidden');
            document.getElementById('hostSetupScreen').classList.remove('hidden');
            
            // Get or create session
            this.sessionId = this.getOrCreateSessionId();
            
            document.getElementById('sessionIdDisplay').textContent = this.sessionId;
            
            // Show recent sessions on setup screen
            this.showRecentSessions();
            
            // Add session name input listener
            document.getElementById('sessionNameInput').addEventListener('input', (e) => {
                this.updateSessionIdPreview(e.target.value);
            });
        }
        
        // Set up Firebase real-time listeners NOW (with sessionId set)
        if (this.db && this.sessionId) {
            this.setupFirebaseListeners();
        }
        
        // Initialize department selector to Global by default
        document.getElementById('departmentSelect').value = 'global';
        this.activeFilters = ['global'];
        this.updateMarkerTypes();
        
        this.setupEventListeners();
        await this.loadUserName();
        if (!isGuest) {
            await this.loadSession();
            if (resumeId) await this.resumeOwnSession(resumeId);
        }
        this.startUpdateLoop();
    },
    
    /** My sessions -> Open: refill the setup form from your saved session so you can re-enter as host. */
    async resumeOwnSession(id) {
        try {
            this.sessionId = id;
            localStorage.setItem('film-spotter-session-id', id);
            document.getElementById('sessionIdDisplay').textContent = id;
            const doc = await this.db.collection('sessions').doc(id).get();
            if (!doc.exists) { this.showMessage('That session no longer exists', true); return; }
            const d = doc.data();
            try { const pd = await this.db.collection('sessions').doc(id).collection('private').doc('config').get(); if (pd.exists) d.videoUrl = pd.data().videoUrl; } catch (e) { console.warn(e); }
            const set = (el, v) => { const e = document.getElementById(el); if (e && v != null) e.value = v; };
            set('videoUrlInput', d.videoUrl); set('projectNameInput', d.projectName); set('sessionNameInput', d.sessionName);
            const chk = (el, v) => { const e = document.getElementById(el); if (e && v != null) e.checked = !!v; };
            chk('allowAllControl', d.allowAllControl); chk('enableWatermark', d.watermarkEnabled); chk('allowDecouple', d.allowDecouple);
            if (d.hasPassword) {
                chk('enablePassword', true);
                const pf = document.getElementById('sessionPassword');
                const pr = document.getElementById('sessionPasswordRow'); if (pr) pr.classList.remove('hidden');
                if (pf) { pf.value = ''; pf.placeholder = 'Keep current password (type a new one to change it)'; }
            }
            history.replaceState(null, '', location.pathname);
            this.showMessage('Session loaded. Check the details and press Enter session.');
        } catch (e) { console.error('resume failed', e); this.showMessage('Could not open that session', true); }
    },

    /** In-page password window (browser pop-ups are unreliable, especially in Safari). Resolves to the text, or null if cancelled. */
    askPassword(sessionName, errorText) {
        return new Promise((resolve) => {
            const m = document.getElementById('joinPasswordModal'), input = document.getElementById('joinPasswordInput'), err = document.getElementById('joinPasswordError');
            document.getElementById('joinPasswordSession').textContent = sessionName || 'this session';
            err.textContent = errorText || '';
            input.value = ''; m.classList.remove('hidden');
            setTimeout(() => input.focus(), 50);
            const done = (val) => {
                document.getElementById('joinPasswordOk').onclick = null; document.getElementById('joinPasswordCancel').onclick = null; input.onkeydown = null;
                resolve(val);
            };
            document.getElementById('joinPasswordOk').onclick = () => { if (!input.value.trim()) { err.textContent = 'Type the password first.'; return; } err.textContent = 'Checking…'; done(input.value.trim()); };
            document.getElementById('joinPasswordCancel').onclick = () => { m.classList.add('hidden'); done(null); };
            input.onkeydown = (e) => { if (e.key === 'Enter') document.getElementById('joinPasswordOk').click(); if (e.key === 'Escape') document.getElementById('joinPasswordCancel').click(); };
        });
    },
    closePasswordModal() { document.getElementById('joinPasswordModal').classList.add('hidden'); },

    /** Passwords are never stored or sent in the clear: SHA-256 of salt + password. */
    async hashPassword(salt, password) {
        const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(salt + ':' + password));
        return Array.from(new Uint8Array(buf)).map(b => b.toString(16).padStart(2, '0')).join('');
    },
    newSalt() { const a = new Uint8Array(12); crypto.getRandomValues(a); return Array.from(a).map(b => b.toString(16).padStart(2, '0')).join(''); },

    async loadSessionDataForGuest(sessionId) {
        try {
            const sessionRef = this.db.collection('sessions').doc(sessionId);
            const doc = await sessionRef.get();
            
            if (doc.exists) {
                const data = doc.data();
                
                // Populate guest fields
                document.getElementById('guestSessionName').value = data.sessionName || sessionId;
                document.getElementById('guestProjectName').value = data.projectName || 'Untitled Project';
                
                console.log('✅ Loaded session data for guest');
            } else {
                document.getElementById('guestSessionName').value = sessionId;
                document.getElementById('guestProjectName').value = 'Session not found';
                console.log('i️ Session exists but has no metadata yet');
            }
        } catch (error) {
            console.error('❌ Error loading session data:', error);
            document.getElementById('guestSessionName').value = sessionId;
            document.getElementById('guestProjectName').value = 'Error loading session';
        }
    },
    
    async joinAsGuest() {
        const userName = document.getElementById('guestUserName').value.trim();
        
        if (!userName) {
            alert('Please enter your name');
            return;
        }
        
        this.userName = userName;
        localStorage.setItem('film-spotter-username', userName);
        
        // CRITICAL: sync the typed guest name into the (hidden) host-screen name
        // field. loadUserName() pre-fills that field with a stale localStorage
        // name on page load, and loadVideo() reads it - without this sync, the
        // stale pre-fill overrides the name the guest just typed.
        const hostNameInput = document.getElementById('userNameInput');
        if (hostNameInput) hostNameInput.value = userName;
        
        // Update header badge immediately
        const badge = document.getElementById('userBadge');
        if (badge) badge.textContent = userName;
        
        // Look at the public part of the session, ask for the password if it has one, then JOIN.
        // The database itself checks the password proof; only participants can read markers, chat and the video link.
        // A wrong password keeps the window open with a message, so you can simply try again.
        let joined = false, errorText = '';
        try {
            while (!joined) {
                const doc = await this.db.collection('sessions').doc(this.sessionId).get();   // fresh each time: the host may have changed it
                if (!doc.exists) { this.closePasswordModal(); alert('This session was not found. Check the link with the host.'); return; }
                const data = doc.data();
                if (data.endedAt) { this.closePasswordModal(); alert('This session has ended.'); return; }
                this.joinProof = null;
                if (data.hasPassword) {
                    const entered = await this.askPassword(data.sessionName, errorText);
                    if (entered === null) return;
                    this.joinProof = await this.hashPassword(data.pwSalt || '', entered);
                }
                joined = await this.registerParticipant();
                if (!joined) {
                    const code = this.lastJoinError && this.lastJoinError.code;
                    if (!data.hasPassword) { alert('Could not join this session. Please try again.'); return; }
                    errorText = (code === 'permission-denied')
                        ? 'That password is not correct. Check it with the host and try again.'
                        : 'Could not reach the session. Check your connection and try again.';
                }
            }
            this.closePasswordModal();
        } catch (error) {
            console.error('Error opening session:', error);
            this.closePasswordModal();
            alert('Could not open this session. Please try again.');
            return;
        }
        
        // Load the session data from Firebase
        await this.loadSessionFromFirebase(this.sessionId);
        
        // Check if video URL was loaded
        const videoUrl = document.getElementById('videoUrlInput').value;
        const projectName = document.getElementById('projectNameInput').value;
        
        if (videoUrl && projectName) {
            // Trigger the actual video loading
            await this.loadVideo();
        } else {
            this.showMessage('⚠️ Session has no video loaded yet. Waiting for host to start...', true);
        }
        
        console.log(`👤 Joined as guest: ${userName}`);
    },
    
    getOrCreateSessionId() {
        let sessionId = localStorage.getItem('film-spotter-session-id');
        if (!sessionId) {
            sessionId = 'session-' + Math.random().toString(36).substr(2, 9);
            localStorage.setItem('film-spotter-session-id', sessionId);
        }
        return sessionId;
    },
    
    updateSessionIdPreview(sessionName) {
        const sessionIdInput = document.getElementById('sessionIdDisplay');
        const copyBtn = document.getElementById('copyLinkBtn');
        
        if (sessionName.trim()) {
            // Show the actual random session ID, not a converted name
            sessionIdInput.textContent = this.sessionId;
            copyBtn.style.display = 'inline-block';
        } else {
            sessionIdInput.textContent = 'Enter session name above';
            copyBtn.style.display = 'none';
        }
    },
    
    async checkFirebaseConnectivity() {
        if (!this.db) return;
        try {
            // Race a tiny real read against a timeout. Blocked requests
            // (ad blockers) typically hang rather than error.
            const probe = this.db.collection('sessions').doc('connectivity-probe').get();
            const timeout = new Promise((_, reject) => setTimeout(() => reject(new Error('timeout')), 8000));
            await Promise.race([probe, timeout]);
            console.log('✅ Firestore connectivity confirmed');
        } catch (error) {
            console.error('❌ Firestore unreachable (likely blocked):', error);
            this.showConnectivityWarning();
        }
    },
    
    showConnectivityWarning() {
        if (document.getElementById('connectivityWarning')) return;
        const banner = document.createElement('div');
        banner.id = 'connectivityWarning';
        banner.style.cssText = 'position: fixed; top: 0; left: 0; right: 0; background: #cc6600; color: white; padding: 10px 20px; z-index: 10001; font-size: 13px; text-align: center; box-shadow: 0 2px 8px rgba(0,0,0,0.4);';
        banner.innerHTML = 'Real-time sync is being blocked, likely by an ad or tracker blocker (common with Opera\'s built-in blocker). Sessions will not sync. Please allow <b>googleapis.com</b> for this site or disable blocking, then reload. <button onclick="location.reload()" style="margin-left: 10px; padding: 3px 10px; border: none; border-radius: 3px; cursor: pointer; background: white; color: #cc6600; font-weight: 600;">Reload</button> <button onclick="this.parentElement.remove()" style="margin-left: 4px; padding: 3px 10px; border: 1px solid white; border-radius: 3px; cursor: pointer; background: transparent; color: white;">Dismiss</button>';
        document.body.prepend(banner);
    },
    
    async joinProWaitlist() {
        const input = document.getElementById('proWaitlistEmail');
        const email = input.value.trim().toLowerCase();
        
        // Basic email validation
        if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
            input.style.borderColor = '#ff4444';
            this.showMessage('Please enter a valid email address', true);
            return;
        }
        
        if (!this.db) {
            this.showMessage('⚠️ Connection unavailable, please try again', true);
            return;
        }
        
        try {
            // Email as doc ID = automatic dedup (re-submitting just updates timestamp)
            await this.db.collection('pro_waitlist').doc(email).set({
                email: email,
                signedUpAt: firebase.firestore.FieldValue.serverTimestamp(),
                source: 'beta-banner'
            });
            
            localStorage.setItem('film-spotter-pro-waitlist', email);
            this.markWaitlistJoined();
            this.showMessage('✓ You are on the Pro launch list!');
            console.log(`📧 Pro waitlist signup: ${email}`);
        } catch (error) {
            console.error('❌ Waitlist signup error:', error);
            this.showMessage('⚠️ Signup failed, please try again later', true);
        }
    },
    
    markWaitlistJoined() {
        const area = document.getElementById('proWaitlistArea');
        if (area) {
            area.innerHTML = '<span style="color: #4a9eff;">✓ You are on the Pro launch list</span>';
        }
    },
    
    copySessionLink() {
        if (!this.sessionId) {
            this.showMessage('⚠️ No active session to share', true);
            return;
        }
        
        // Permission check (hosts always can; defaults to allowed for guests
        // unless the host revoked it)
        if (!this.isHost && this.canCopyLink === false) {
            this.showMessage('⛔ The host has disabled link sharing for you', true);
            return;
        }
        
        // Get base URL without query parameters
        const baseUrl = window.location.origin + window.location.pathname;
        const sessionLink = `${baseUrl}?session=${this.sessionId}`;
        
        console.log(`📋 Base URL: ${baseUrl}`);
        console.log(`📋 Session ID: ${this.sessionId}`);
        console.log(`📋 Full link: ${sessionLink}`);
        
        // Check if clipboard API is actually available (Safari blocks on HTTP)
        const hasClipboard = navigator.clipboard && typeof navigator.clipboard.writeText === 'function';
        
        if (hasClipboard) {
            // Try modern clipboard API
            navigator.clipboard.writeText(sessionLink).then(() => {
                this.showMessage(`✓ Session link copied`);
                console.log('✅ Copied via clipboard API');
            }).catch((error) => {
                console.warn('Clipboard API failed, using fallback:', error);
                this.fallbackCopy(sessionLink);
            });
        } else {
            // Use fallback immediately
            console.log('📋 Using fallback copy (no clipboard API)');
            this.fallbackCopy(sessionLink);
        }
    },
    
    fallbackCopy(text) {
        // Create temporary textarea
        const textarea = document.createElement('textarea');
        textarea.value = text;
        textarea.style.position = 'fixed';
        textarea.style.opacity = '0';
        document.body.appendChild(textarea);
        textarea.select();
        
        try {
            const successful = document.execCommand('copy');
            if (successful) {
                this.showMessage(`✓ Session link copied`);
                console.log('✅ Copied via fallback method');
            } else {
                // Last resort: show prompt
                prompt('Copy this link to share:', text);
            }
        } catch (err) {
            console.error('Fallback copy failed:', err);
            prompt('Copy this link to share:', text);
        } finally {
            document.body.removeChild(textarea);
        }
    },
    
    showRecentSessions() {
        const recentSessionsDiv = document.getElementById('recentSessions');
        const listDiv = document.getElementById('recentSessionsList');
        
        // Get recent sessions from localStorage
        const recentSessions = JSON.parse(localStorage.getItem('film-spotter-recent-sessions') || '[]');
        
        if (recentSessions.length > 0) {
            recentSessionsDiv.classList.remove('hidden');
            listDiv.innerHTML = recentSessions.slice(0, 5).map(session => `
                <div class="recent-session-item" onclick="app.joinRecentSession(${jsArg(session.id)})">
                    <div class="recent-session-name">${esc(session.name || 'Unnamed Session')}</div>
                    <div class="recent-session-id">${esc(session.id)}</div>
                </div>
            `).join('');
        } else {
            recentSessionsDiv.classList.add('hidden');
        }
    },
    
    joinRecentSession(sessionId) {
        // Set session ID
        this.sessionId = sessionId;
        localStorage.setItem('film-spotter-session-id', sessionId);
        
        // Update display
        document.getElementById('sessionIdDisplay').textContent = sessionId;
        
        // Set up listeners for this session
        if (this.db && this.sessionId) {
            // Clear any existing listeners first
            this.unsubscribeListeners.forEach(unsub => unsub());
            this.unsubscribeListeners = [];
            
            // Set up new listeners for this session
            this.setupFirebaseListeners();
        }
        
        // Load session data from Firebase
        if (this.db) {
            this.loadSessionFromFirebase(sessionId);
        }
        
        this.showMessage(`✓ Switched to session: ${sessionId}`);
    },
    
    saveSessionToRecents(sessionId, sessionName) {
        const recentSessions = JSON.parse(localStorage.getItem('film-spotter-recent-sessions') || '[]');
        
        // Remove if already exists
        const filtered = recentSessions.filter(s => s.id !== sessionId);
        
        // Add to front
        filtered.unshift({
            id: sessionId,
            name: sessionName,
            timestamp: Date.now()
        });
        
        // Keep only last 10
        const trimmed = filtered.slice(0, 10);
        
        localStorage.setItem('film-spotter-recent-sessions', JSON.stringify(trimmed));
    },
    
    async loadUserName() {
        const savedName = localStorage.getItem('film-spotter-username');
        if (savedName) {
            this.userName = savedName;
            document.getElementById('userNameInput').value = savedName;
            document.getElementById('userBadge').textContent = savedName;
        }
    },
    
    setupEventListeners() {
        // Don't setup custom timeline here - wait until video loads
        
        // Enter key to mark hit point (like chat)
        const hitPointInput = document.getElementById('hitPointNote');
        if (hitPointInput) {
            hitPointInput.addEventListener('keydown', (e) => {
                if (e.key === 'Enter' && !e.shiftKey) {
                    e.preventDefault();
                    this.markHitPoint();
                }
            });
        }
        
        // Save username when it changes
        document.getElementById('userNameInput').addEventListener('change', (e) => {
            this.userName = e.target.value.trim() || 'Anonymous';
            localStorage.setItem('film-spotter-username', this.userName);
            document.getElementById('userBadge').textContent = this.userName;
        });
        
        // Make category checkboxes behave like radio buttons
        document.querySelectorAll('input[name="category"]').forEach(checkbox => {
            checkbox.addEventListener('change', (e) => {
                if (e.target.checked) {
                    document.querySelectorAll('input[name="category"]').forEach(cb => {
                        if (cb !== e.target) cb.checked = false;
                    });
                }
            });
        });
        
        // Make usage checkboxes behave like radio buttons
        document.querySelectorAll('input[name="usage"]').forEach(checkbox => {
            checkbox.addEventListener('change', (e) => {
                if (e.target.checked) {
                    document.querySelectorAll('input[name="usage"]').forEach(cb => {
                        if (cb !== e.target) cb.checked = false;
                    });
                }
            });
        });
        
        // Make edit modal category checkboxes behave like radio buttons
        document.querySelectorAll('input[name="edit-category"]').forEach(checkbox => {
            checkbox.addEventListener('change', (e) => {
                if (e.target.checked) {
                    document.querySelectorAll('input[name="edit-category"]').forEach(cb => {
                        if (cb !== e.target) cb.checked = false;
                    });
                }
            });
        });
        
        // Make edit modal usage checkboxes behave like radio buttons
        document.querySelectorAll('input[name="edit-usage"]').forEach(checkbox => {
            checkbox.addEventListener('change', (e) => {
                if (e.target.checked) {
                    document.querySelectorAll('input[name="edit-usage"]').forEach(cb => {
                        if (cb !== e.target) cb.checked = false;
                    });
                }
            });
        });
        
        // Double-click timecode to edit and jump
        const timecodeDisplay = document.getElementById('timecode');
        timecodeDisplay.style.cursor = 'pointer';
        timecodeDisplay.addEventListener('click', () => {
            const currentTC = timecodeDisplay.textContent;
            timecodeDisplay.contentEditable = 'true';
            timecodeDisplay.style.background = '#404040';
            timecodeDisplay.style.outline = '2px solid #0066cc';
            timecodeDisplay.focus();
            
            // Select all text
            const range = document.createRange();
            range.selectNodeContents(timecodeDisplay);
            const sel = window.getSelection();
            sel.removeAllRanges();
            sel.addRange(range);
        });
        
        document.getElementById('timecode').addEventListener('keydown', (e) => {
            if (e.key === 'Enter') {
                e.preventDefault();
                this.jumpToFrame(e.target.textContent);
                this.syncPlaybackState(); // Sync to other users
                e.target.contentEditable = 'false';
                e.target.style.background = '';
                e.target.style.outline = '';
                e.target.blur();
            } else if (e.key === 'Escape') {
                e.target.contentEditable = 'false';
                e.target.style.background = '';
                e.target.style.outline = '';
                e.target.blur();
                this.updateTimecode();
            }
        });
        
        document.getElementById('timecode').addEventListener('blur', (e) => {
            e.target.contentEditable = 'false';
            e.target.style.background = '';
            e.target.style.outline = '';
            this.updateTimecode();
        });
        
        // Video time update
        this.video.addEventListener('timeupdate', () => {
            this.updateTimecode();
            this.updateTimelineMarkers();
            this.highlightCurrentEvent();
        });
        
        // Keyboard shortcuts
        document.addEventListener('keydown', (e) => {
            // Don't trigger shortcuts if user is typing in an input field or editing timecode
            const isTyping = e.target.tagName === 'INPUT' || 
                            e.target.tagName === 'TEXTAREA' ||
                            e.target.contentEditable === 'true';
            
            if (isTyping) {
                return; // Let the user type normally
            }
            
            // Prevent default for specific keys only when not typing
            if (['Space', 'ArrowLeft', 'ArrowRight', 'Comma', 'Period'].includes(e.code)) {
                e.preventDefault();
            }
            
            if (e.code === 'Space') {
                this.togglePlayPause();
            } else if (e.code === 'ArrowLeft') {
                this.previousFrame();
            } else if (e.code === 'ArrowRight') {
                this.nextFrame();
            } else if (e.code === 'Comma') {
                // , key = jump back 5 seconds
                if (!this.canControl && !this.decoupled) {
                    this.showMessage('⛔ You do not have permission to control playback', true);
                    return;
                }
                this.video.currentTime = Math.max(0, this.video.currentTime - 5);
                this.syncPlaybackState();
            } else if (e.code === 'Period') {
                // . key = jump forward 5 seconds
                if (!this.canControl && !this.decoupled) {
                    this.showMessage('⛔ You do not have permission to control playback', true);
                    return;
                }
                this.video.currentTime = Math.min(this.video.duration, this.video.currentTime + 5);
                this.syncPlaybackState();
            } else if (e.code === 'KeyM') {
                this.markHitPoint();
            }
        });
    },
    
    setupCustomTimeline() {
        const track = document.getElementById('timelineTrack');
        const progress = document.getElementById('timelineProgress');
        const handle = document.getElementById('timelineHandle');
        let isDragging = false;
        
        if (!track || !progress || !handle) {
            console.error('❌ Timeline elements not found');
            return;
        }
        
        // Update timeline visuals
        const updateTimelineUI = () => {
            if (!this.video) {
                console.log('⚠️ No video element');
                return;
            }
            
            // Update current time
            const currentDisplay = document.getElementById('currentTimeDisplay');
            if (currentDisplay) {
                currentDisplay.textContent = this.formatTimecode(this.video.currentTime);
            }
            
            // Update duration and progress bar when duration available
            if (this.video.duration && isFinite(this.video.duration)) {
                const durationDisplay = document.getElementById('durationDisplay');
                if (durationDisplay) {
                    durationDisplay.textContent = this.formatTimecode(this.video.duration);
                    durationDisplay.style.opacity = '1'; // Show it once loaded
                }
                
                const percent = (this.video.currentTime / this.video.duration) * 100;
                progress.style.width = `${percent}%`;
                handle.style.left = `${percent}%`;
                console.log(`📊 Timeline: ${percent.toFixed(1)}% (${this.video.currentTime.toFixed(2)}s / ${this.video.duration.toFixed(2)}s)`);
            } else {
                console.log('⚠️ Duration not ready:', this.video.duration);
            }
        };
        
        // Seek to position
        const seekToPosition = (clientX) => {
            if (!this.canControl && !this.decoupled) {
                this.showMessage('⛔ You do not have permission to control playback', true);
                return;
            }
            if (!this.video || !this.video.duration) return;
            
            const rect = track.getBoundingClientRect();
            const percent = Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));
            const newTime = percent * this.video.duration;
            
            this.video.currentTime = newTime;
            this.syncPlaybackState();
            updateTimelineUI();
        };
        
        // Mouse/touch handlers
        track.addEventListener('mousedown', (e) => {
            isDragging = true;
            seekToPosition(e.clientX);
        });
        
        document.addEventListener('mousemove', (e) => {
            if (isDragging) {
                seekToPosition(e.clientX);
            }
        });
        
        document.addEventListener('mouseup', () => {
            isDragging = false;
        });
        
        // Add tooltip on hover
        const tooltip = document.createElement('div');
        tooltip.style.cssText = 'position: absolute; bottom: 105%; left: 0; background: rgba(0,0,0,0.9); color: white; padding: 4px 8px; border-radius: 4px; font-size: 11px; font-family: monospace; pointer-events: none; opacity: 0; transition: opacity 0.2s; white-space: nowrap; z-index: 10;';
        track.appendChild(tooltip);
        
        track.addEventListener('mousemove', (e) => {
            const rect = track.getBoundingClientRect();
            const percent = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
            
            if (this.video && this.video.duration && isFinite(this.video.duration)) {
                const time = percent * this.video.duration;
                const tc = this.formatTimecode(time);
                tooltip.textContent = tc;
            } else {
                // Show percentage if duration not ready
                tooltip.textContent = `${(percent * 100).toFixed(0)}%`;
            }
            
            tooltip.style.left = `${percent * 100}%`;
            tooltip.style.transform = 'translateX(-50%)';
            tooltip.style.opacity = '1';
        });
        
        track.addEventListener('mouseleave', () => {
            tooltip.style.opacity = '0';
        });
        
        // Update on video timeupdate
        this.video.addEventListener('timeupdate', () => {
            updateTimelineUI();
        });
        
        this.video.addEventListener('loadedmetadata', () => {
            console.log('📹 Metadata loaded - Duration:', this.video.duration);
            updateTimelineUI();
            this.generateTimelineTicks();
            // Update markers when metadata loads
            if (this.updateCustomTimelineMarkers) {
                this.updateCustomTimelineMarkers();
            }
        });
        
        this.video.addEventListener('canplay', () => {
            console.log('📹 Video can play');
            updateTimelineUI();
        });
        
        // Force initial call after a short delay
        setTimeout(() => {
            console.log('⏱️ Force update timeline');
            updateTimelineUI();
        }, 100);
        
        // Check for duration every 500ms for up to 10 seconds
        let durationCheckCount = 0;
        const durationCheckInterval = setInterval(() => {
            durationCheckCount++;
            if (this.video.duration && isFinite(this.video.duration)) {
                console.log(`✅ Duration loaded: ${this.video.duration}s`);
                updateTimelineUI();
                this.generateTimelineTicks();
                clearInterval(durationCheckInterval);
            } else if (durationCheckCount >= 20) {
                console.warn('⚠️ Duration never loaded after 10 seconds');
                clearInterval(durationCheckInterval);
            }
        }, 500);
        
        // Generate timeline ticks
        this.generateTimelineTicks = () => {
            if (!this.video || !this.video.duration || !isFinite(this.video.duration)) {
                console.log('⚠️ Skipping tick generation, duration not ready');
                return;
            }
            
            const container = document.getElementById('timelineTicks');
            if (!container) return;
            container.innerHTML = '';
            
            const duration = this.video.duration;
            console.log(`📏 Generating quarter markers for duration: ${duration}s`);
            
            // Add simple quarter markers (25%, 50%, 75%)
            [0.25, 0.5, 0.75].forEach(fraction => {
                const percent = fraction * 100;
                const tick = document.createElement('div');
                tick.className = 'timeline-tick major';
                tick.style.left = `${percent}%`;
                container.appendChild(tick);
            });
        };
        
        // Update markers on timeline
        this.updateCustomTimelineMarkers = () => {
            if (!this.video || !this.video.duration) return;
            
            const container = document.getElementById('timelineMarkersContainer');
            container.innerHTML = '';
            
            this.storage.hitPoints.forEach(hp => {
                const percent = (hp.time / this.video.duration) * 100;
                const dot = document.createElement('div');
                dot.className = 'timeline-marker-dot';
                dot.style.left = `${percent}%`;
                dot.title = `${hp.timecode} - ${hp.note}`;
                
                // Set color based on department
                const deptColors = {
                    music: '#ffcc00',    // Yellow/Gold
                    sound: '#00ccff',    // Blue/Cyan
                    vfx: '#9933ff',      // Purple/Magenta
                    edit: '#00cc00',     // Green
                    color: '#ff6600'     // Orange
                };
                dot.style.background = deptColors[hp.department] || 'white';
                
                container.appendChild(dot);
            });
        };
    },
    
    async loadSession() {
        try {
            const sessionData = localStorage.getItem('film-spotter-session');
            if (sessionData) {
                const session = JSON.parse(sessionData);
                if (session.videoUrl) {
                    document.getElementById('videoUrlInput').value = session.videoUrl;
                    document.getElementById('projectNameInput').value = session.projectName || '';
                }
            }
            
            // Load saved timecode offset
            const savedOffset = localStorage.getItem('film-spotter-offset-' + this.sessionId);
            if (savedOffset) {
                this.timecodeOffset = parseFloat(savedOffset);
                const time = this.timecodeOffset;
                const hours = Math.floor(time / 3600);
                const minutes = Math.floor((time % 3600) / 60);
                const seconds = Math.floor(time % 60);
                const frames = Math.round((time % 1) * this.fps);
                const tc = `${String(hours).padStart(2, '0')}:${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}:${String(frames).padStart(2, '0')}`;
                document.getElementById('timecodeOffset').value = tc;
            }
            
            // Load saved drift calibration
            const savedCalibration = localStorage.getItem('film-spotter-calibration-' + this.sessionId);
            if (savedCalibration) {
                this.driftCalibration = parseFloat(savedCalibration);
                this.updateCalibrationStatus();
                console.log(`🎯 Loaded drift calibration: ${this.driftCalibration}`);
            }
        } catch (error) {
            console.log('No existing session found');
        }
        
        // Load hit points and chat
        this.loadStoredData();
        await this.refreshHitPoints();
        await this.refreshChat();
    },
    
    loadStoredData() {
        try {
            const hitPoints = localStorage.getItem('film-spotter-hitpoints-' + this.sessionId);
            if (hitPoints) {
                this.storage.hitPoints = JSON.parse(hitPoints);
            }
            
            const chat = localStorage.getItem('film-spotter-chat-' + this.sessionId);
            if (chat) {
                this.storage.chatMessages = JSON.parse(chat);
            }
        } catch (error) {
            console.log('Error loading stored data');
        }
    },
    
    async saveMarkerToFirebase(marker) {
        if (!this.db || !this.sessionId) {
            console.warn('⚠️ Firebase not initialized or no session ID');
            console.warn('   this.db:', this.db ? 'EXISTS' : 'NULL');
            console.warn('   this.sessionId:', this.sessionId);
            return;
        }
        
        console.log(`💾 Attempting to save marker to Firebase...`);
        console.log(`   Session: ${this.sessionId}`);
        console.log(`   Marker ID: ${marker.id}`);
        console.log(`   User: ${this.userName}`);
        
        try {
            const path = `sessions/${this.sessionId}/markers/${marker.id}`;
            console.log(`   Path: ${path}`);
            
            // Save marker as individual document in subcollection
            await this.db.collection('sessions').doc(this.sessionId)
                .collection('markers').doc(marker.id).set(marker.uid ? marker : { ...marker, uid: (window.FSAuth && FSAuth.uid) || null });
            
            console.log(`✅ Saved marker ${marker.id} to Firebase by ${this.userName}`);
        } catch (error) {
            console.error('❌ Error saving marker to Firebase:', error);
            console.error('   Error code:', error.code);
            console.error('   Error message:', error.message);
            this.showMessage(`❌ Failed to save marker: ${error.message}`, true);
            throw error; // Re-throw so caller knows it failed
        }
    },
    
    async saveChatToFirebase(message) {
        if (!this.db || !this.sessionId) {
            console.warn('⚠️ Firebase not initialized or no session ID');
            console.warn('   this.db:', this.db ? 'EXISTS' : 'NULL');
            console.warn('   this.sessionId:', this.sessionId);
            return;
        }
        
        console.log(`💬 Attempting to save chat to Firebase...`);
        console.log(`   Session: ${this.sessionId}`);
        console.log(`   Message ID: ${message.id}`);
        console.log(`   User: ${this.userName}`);
        
        try {
            const path = `sessions/${this.sessionId}/chat/${message.id}`;
            console.log(`   Path: ${path}`);
            
            // Save chat message as individual document in subcollection
            await this.db.collection('sessions').doc(this.sessionId)
                .collection('chat').doc(message.id).set({ ...message, uid: (window.FSAuth && FSAuth.uid) || null });
            
            console.log(`✅ Saved chat message ${message.id} to Firebase by ${this.userName}`);
        } catch (error) {
            console.error('❌ Error saving chat to Firebase:', error);
            console.error('   Error code:', error.code);
            console.error('   Error message:', error.message);
            this.showMessage(`❌ Failed to send message: ${error.message}`, true);
            throw error;
        }
    },
    
    saveStoredData() {
        try {
            // Save to localStorage as backup
            localStorage.setItem('film-spotter-hitpoints-' + this.sessionId, JSON.stringify(this.storage.hitPoints));
            localStorage.setItem('film-spotter-chat-' + this.sessionId, JSON.stringify(this.storage.chatMessages));
            
            // Sync to Firebase if connected
            if (this.db) {
                this.syncToFirebase();
            }
        } catch (error) {
            console.error('Error saving data:', error);
        }
    },
    
    async syncToFirebase() {
        // Called whenever markers/chat are saved. It must NEVER publish playback: playback is published only by
        // syncPlaybackState(), which respects "unsynced" and permissions. (Publishing it here let an unsynced
        // viewer's position drag everyone else around, and fight the host's pause.)
        if (!this.db || !this.sessionId || !this.isHost) return;
        try {
            await this.db.collection('sessions').doc(this.sessionId).set({
                timecodeOffset: this.timecodeOffset,
                lastUpdated: firebase.firestore.FieldValue.serverTimestamp()
            }, { merge: true });
        } catch (error) {
            console.error('❌ Firebase sync error:', error);
        }
    },
    
    setupFirebaseListeners() {
        if (!this.db || !this.sessionId) return;
        // Database rules only let participants read a session's markers/chat/people, so we only start
        // listening once we have joined (this.listenersAllowed). Earlier calls are harmless no-ops.
        if (!this.listenersAllowed) return;
        this.unsubscribeListeners.forEach(unsub => unsub());
        this.unsubscribeListeners = [];
        
        console.log(`🔥 Setting up Firebase listeners for session: ${this.sessionId}, user: ${this.userName}`);
        
        const sessionRef = this.db.collection('sessions').doc(this.sessionId);
        
        // Listen for MARKERS subcollection changes
        const markersUnsubscribe = sessionRef.collection('markers').onSnapshot((snapshot) => {
            console.log(`📍 Markers snapshot: ${snapshot.docChanges().length} changes`);
            snapshot.docChanges().forEach((change) => {
                const marker = change.doc.data();
                console.log(`Marker change type: ${change.type}, marker:`, marker);
                
                if (change.type === 'added') {
                    // Check if we already have this marker
                    const exists = this.storage.hitPoints.find(hp => hp.id === marker.id);
                    if (!exists) {
                        console.log(`➕ New marker added: ${marker.id} by ${marker.user} at ${marker.timecode}`);
                        this.storage.hitPoints.push(marker);
                        this.storage.hitPoints.sort((a, b) => a.time - b.time);
                        localStorage.setItem('film-spotter-hitpoints-' + this.sessionId, JSON.stringify(this.storage.hitPoints));
                        this.refreshHitPoints();
                    } else {
                        console.log(`➕ Marker ${marker.id} already exists, skipping`);
                    }
                } else if (change.type === 'modified') {
                    // Update existing marker
                    const index = this.storage.hitPoints.findIndex(hp => hp.id === marker.id);
                    if (index !== -1) {
                        console.log(`✏️ Marker updated: ${marker.id}`);
                        this.storage.hitPoints[index] = marker;
                        localStorage.setItem('film-spotter-hitpoints-' + this.sessionId, JSON.stringify(this.storage.hitPoints));
                        this.refreshHitPoints();
                    }
                } else if (change.type === 'removed') {
                    // Remove marker
                    console.log(`🗑️ Marker removed: ${marker.id}`);
                    this.storage.hitPoints = this.storage.hitPoints.filter(hp => hp.id !== marker.id);
                    localStorage.setItem('film-spotter-hitpoints-' + this.sessionId, JSON.stringify(this.storage.hitPoints));
                    this.refreshHitPoints();
                }
            });
        }, (error) => {
            console.error('❌ Markers listener error:', error);
        });
        
        // Listen for CHAT subcollection changes
        const chatUnsubscribe = sessionRef.collection('chat').onSnapshot((snapshot) => {
            console.log(`💬 Chat snapshot: ${snapshot.docChanges().length} changes`);
            snapshot.docChanges().forEach((change) => {
                const message = change.doc.data();
                console.log(`Chat change type: ${change.type}, message:`, message);
                
                if (change.type === 'added') {
                    const exists = this.storage.chatMessages.find(msg => msg.id === message.id);
                    if (!exists) {
                        console.log(`💬 New chat message: ${message.id} by ${message.user}: "${message.text}"`);
                        this.storage.chatMessages.push(message);
                        this.storage.chatMessages.sort((a, b) => new Date(a.timestamp) - new Date(b.timestamp));
                        localStorage.setItem('film-spotter-chat-' + this.sessionId, JSON.stringify(this.storage.chatMessages));
                        this.refreshChat();
                    } else {
                        console.log(`💬 Chat message ${message.id} already exists, skipping`);
                    }
                }
            });
        }, (error) => {
            console.error('❌ Chat listener error:', error);
        });
        
        // Listen for SESSION-LEVEL updates (playback, offset, etc.)
        const sessionUnsubscribe = sessionRef.onSnapshot((doc) => {
            if (doc.exists) {
                const data = doc.data();
                if (data.endedAt && !this.endingSession) {
                    this.endingSession = true;
                    alert('The host ended this session.');
                    localStorage.removeItem('film-spotter-session-id');
                    location.href = location.pathname;
                    return;
                }
                
                // Sync playback state (only if video is loaded)
                const ps0 = data.playbackState;
                const isFreshState = !!ps0 && ps0.timestamp !== this._lastPlaybackStamp;   // the same state arriving again (any other field changed) is not news
                if (!this.decoupled && ps0 && ps0.updatedBy !== this.userName && isFreshState && this.video && this.video.readyState >= 2) {
                    this._lastPlaybackStamp = ps0.timestamp;
                    this.logPlay('apply', ps0);
                    // a newer instruction replaces any catch-up still running from an older one
                    clearInterval(this._catchUp); clearTimeout(this._catchUpSafety);
                    const timeDiff = Math.abs(this.video.currentTime - data.playbackState.currentTime);
                    
                    // Always sync position when paused (critical for frame-accurate stops and nudges)
                    if (!data.playbackState.isPlaying && this.video.paused) {
                        // Both are paused - sync position even for tiny frame nudges
                        if (timeDiff > 0.001) { // Any movement at all
                            this.video.currentTime = data.playbackState.currentTime;
                            console.log(`🔄 Synced POSITION at ${data.playbackState.currentTime.toFixed(3)}s from ${data.playbackState.updatedBy}`);
                        }
                    }
                    // Pause if remote is paused but we're playing
                    else if (!data.playbackState.isPlaying && !this.video.paused) {
                        const isBehind = this.video.currentTime < data.playbackState.currentTime;
                        const catchUpThreshold = 0.5; // If more than 0.5s behind, catch up first
                        
                        if (isBehind && timeDiff > catchUpThreshold) {
                            // We're behind - keep playing to catch up
                            console.log(`⏩ Catching up: ${timeDiff.toFixed(2)}s behind target ${data.playbackState.currentTime.toFixed(3)}s`);
                            
                            // Set up a check to pause when caught up
                            const checkCatchUp = this._catchUp = setInterval(() => {
                                const currentDiff = data.playbackState.currentTime - this.video.currentTime;
                                if (currentDiff <= 0.1 || this.video.currentTime >= data.playbackState.currentTime) {
                                    // Caught up! Now pause
                                    clearInterval(checkCatchUp);
                                    this.video.pause();
                                    this.video.currentTime = data.playbackState.currentTime;
                                    console.log(`✓ Caught up and paused at ${data.playbackState.currentTime.toFixed(3)}s`);
                                }
                            }, 100);
                            
                            // Safety: force pause after 5 seconds even if not caught up
                            this._catchUpSafety = setTimeout(() => {
                                clearInterval(checkCatchUp);
                                if (!this.video.paused) {
                                    this.video.pause();
                                    this.video.currentTime = data.playbackState.currentTime;
                                    console.log(`⏸ Forced pause (timeout) at ${data.playbackState.currentTime.toFixed(3)}s`);
                                }
                            }, 5000);
                        } else {
                            // Close enough or ahead - pause immediately
                            this.video.pause();
                            this.video.currentTime = data.playbackState.currentTime;
                            console.log(`🔄 Synced STOP at ${data.playbackState.currentTime.toFixed(3)}s from ${data.playbackState.updatedBy}`);
                        }
                    } 
                    // Sync play state
                    else if (data.playbackState.isPlaying && this.video.paused) {
                        this.video.currentTime = data.playbackState.currentTime;
                        this.video.play().catch(e => console.log('Play blocked:', e));
                        console.log(`🔄 Synced PLAY from ${data.playbackState.currentTime.toFixed(3)}s`);
                    }
                    // Sync seek while playing (only if difference > 0.5s to avoid jitter)
                    else if (data.playbackState.isPlaying && !this.video.paused && timeDiff > 0.5) {
                        this.video.currentTime = data.playbackState.currentTime;
                        console.log(`🔄 Synced SEEK to ${data.playbackState.currentTime.toFixed(3)}s`);
                    }
                }
                
                // Sync timecode offset
                if (data.timecodeOffset !== undefined && data.timecodeOffset !== this.timecodeOffset) {
                    this.timecodeOffset = data.timecodeOffset;
                    
                    // Update the offset input field
                    const offsetSeconds = data.timecodeOffset;
                    const hours = Math.floor(offsetSeconds / 3600);
                    const minutes = Math.floor((offsetSeconds % 3600) / 60);
                    const seconds = Math.floor(offsetSeconds % 60);
                    const frames = Math.round((offsetSeconds % 1) * this.fps);
                    const offsetTC = `${String(hours).padStart(2, '0')}:${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}:${String(frames).padStart(2, '0')}`;
                    
                    document.getElementById('timecodeOffset').value = offsetTC;
                    this.updateTimecode();
                    console.log('🔄 Synced timecode offset from Firebase');
                }
                
                // Sync "allow unsync" host setting
                if (data.allowDecouple !== undefined && data.allowDecouple !== this.allowDecouple) {
                    this.allowDecouple = data.allowDecouple;
                    if (!this.allowDecouple && this.decoupled && !this.isHost) {
                        this.showMessage('Host turned off unsyncing. Resyncing you now.');
                        this.resync();
                    }
                    this.updateDecoupleUI();
                }

                // Sync viewer watermark size (host decision applies to everyone)
                if (data.watermarkSize && data.watermarkSize !== this.watermarkSize) {
                    this.setWatermarkSize(data.watermarkSize);
                }

                // Sync viewer watermark setting (host decision applies to everyone)
                if (data.watermarkEnabled !== undefined && data.watermarkEnabled !== this.watermarkEnabled) {
                    if (data.sessionName && (!this.sessionName || this.sessionName === this.sessionId)) this.sessionName = data.sessionName;
                    this.applyWatermark(data.watermarkEnabled);
                }
                
                // Sync drift calibration (all participants get corrected timecodes)
                if (data.driftCalibration !== undefined && data.driftCalibration !== this.driftCalibration) {
                    this.driftCalibration = data.driftCalibration;
                    localStorage.setItem('film-spotter-calibration-' + this.sessionId, this.driftCalibration.toString());
                    this.updateTimecode();
                    this.recalculateEventTimecodes();
                    this.updateCalibrationStatus();
                    const driftPercent = ((this.driftCalibration - 1) * 100).toFixed(4);
                    if (this.driftCalibration !== 1.0) {
                        this.showMessage(`✓ Drift calibration synced: ${driftPercent}% correction`);
                    }
                    console.log(`🔄 Synced drift calibration from Firebase: ${this.driftCalibration}`);
                }
            }
        }, (error) => {
            console.error('❌ Session listener error:', error);
        });
        
        this.unsubscribeListeners.push(markersUnsubscribe, chatUnsubscribe, sessionUnsubscribe);
        
        // Listen for PARTICIPANTS changes
        const participantsUnsubscribe = sessionRef.collection('participants').onSnapshot((snapshot) => {
            const participants = [];
            let foundMyself = false;
            
            // Helper: normalize lastSeen (handles server Timestamp objects, legacy
            // numbers, and null pending-server-ack timestamps)
            const toMillisSafe = (ls) => {
                if (!ls) return null; // pending server timestamp = just wrote = active
                if (typeof ls.toMillis === 'function') return ls.toMillis();
                if (typeof ls === 'number') return ls;
                return null;
            };
            
            // First pass: find the NEWEST heartbeat (server time). Comparing
            // server-time to server-time eliminates client clock skew entirely.
            let newestSeen = 0;
            snapshot.forEach(doc => {
                const t = toMillisSafe(doc.data().lastSeen);
                if (t && t > newestSeen) newestSeen = t;
            });
            
            snapshot.forEach(doc => {
                const data = doc.data();
                
                // Check if this is us
                if (data.id === this.myParticipantId) {
                    foundMyself = true;
                    // Update our own permissions
                    this.isHost = data.isHost || false;
                    this.canMark = data.canMark !== false;
                    this.canChat = data.canChat !== false;
                    this.canControl = data.canControl !== false;
                    this.canCopyLink = data.canCopyLink !== false;
                    console.log(`🔐 My permissions updated: isHost=${this.isHost}, canMark=${this.canMark}, canChat=${this.canChat}`);
                    this.updateDecoupleUI();
                }
                
                const lastSeenTime = toMillisSafe(data.lastSeen);
                
                // No/pending timestamp = just joined or just heartbeat = active
                if (lastSeenTime === null) {
                    console.log(`✅ ${data.name} active (just joined)`);
                    participants.push(data);
                    return;
                }
                
                // Active if within 35s of the newest heartbeat in the session
                // (heartbeats fire every 10s, so 35s = ~3 missed beats = stale)
                const behindNewest = newestSeen - lastSeenTime;
                if (behindNewest < 35000) {
                    participants.push(data);
                } else {
                    console.log(`⏰ ${data.name} inactive: ${Math.round(behindNewest/1000)}s behind newest heartbeat`);
                }
            });
            
            // Check if we've been kicked (not in participant list anymore)
            if (this.myParticipantId && !foundMyself && this.participantUpdateCount > 2 && !this.endingSession && !this.leavingOnPurpose) {
                alert('You have been removed from this session by the host.');
                // Clear heartbeat
                if (this.participantHeartbeat) {
                    clearInterval(this.participantHeartbeat);
                }
                // Reload page to reset
                setTimeout(() => location.reload(), 1000);
                return;
            }
            
            // Update participant count in header
            const activeCount = participants.length;
            this.participantUpdateCount++;
            
            // Force update first 3 times OR when count changes
            const shouldUpdate = this.participantUpdateCount <= 3 || activeCount !== this.lastParticipantCount;
            
            console.log(`Checking count: current=${activeCount}, last=${this.lastParticipantCount}, update#${this.participantUpdateCount}, will${shouldUpdate ? '' : ' NOT'} update`);
            
            if (shouldUpdate) {
                const text = `${activeCount} user${activeCount !== 1 ? 's' : ''}`;
                document.getElementById('activeUsers').textContent = text;
                this.lastParticipantCount = activeCount;
                console.log(`👥 Updated UI to: ${text}`);
            }
            
            // Always update participants panel (it's hidden unless opened)
            this.updateParticipantsPanel(participants);
        }, (error) => {
            console.error('❌ Participants listener error:', error);
        });
        
        this.unsubscribeListeners.push(participantsUnsubscribe);
    },
    
    updateParticipantsPanel(participants) {
        this.latestParticipants = participants;
        const panel = document.getElementById('participantsList');
        if (!panel) {
            return;
        }
        
        if (participants.length === 0) {
            panel.innerHTML = '<p class="empty-state">No participants</p>';
            return;
        }
        
        panel.innerHTML = participants.map(p => {
            const isMe = p.id === this.myParticipantId;
            const showControls = this.isHost && !isMe;
            const hostBadge = p.isHost ? '<span class="p-badge">HOST</span>' : '';
            const perm = (key, label, on, tip) => `<button class="p-btn${on ? ' on' : ''}" onclick="app.togglePermission(${jsArg(p.id)}, '${key}')" title="${tip}" aria-pressed="${on ? 'true' : 'false'}">${label}</button>`;
            const initial = esc((p.name || '?').trim().charAt(0).toUpperCase());

            return `
                <div class="p-row">
                    <div class="p-main">
                        <span class="p-avatar">${initial}</span>
                        <div class="p-id">
                            <div class="p-name">${esc(p.name)}${isMe ? ' <span class="p-you">(you)</span>' : ''}${hostBadge}</div>
                            <div class="p-sub">
                                ${p.canControl ? 'Controls' : 'No control'} &middot;
                                ${p.canMark ? 'Can mark' : 'View only'} &middot;
                                ${p.canChat ? 'Can chat' : 'Muted'} &middot;
                                ${p.canCopyLink !== false ? 'Can share link' : 'No sharing'}
                            </div>
                        </div>
                    </div>
                    ${showControls ? `
                        <div class="p-actions">
                            ${perm('control', 'Control', p.canControl, 'Toggle playback control')}
                            ${perm('mark', 'Mark', p.canMark, 'Toggle mark permission')}
                            ${perm('chat', 'Chat', p.canChat, 'Toggle chat permission')}
                            ${perm('copylink', 'Share', p.canCopyLink !== false, 'Toggle share-link permission')}
                            <span class="p-sep"></span>
                            <button class="p-btn" onclick="app.makeHost(${jsArg(p.id)})" title="Make this person the host">Make host</button>
                            <button class="p-btn p-danger" onclick="app.kickUser(${jsArg(p.id)})" title="Remove from session">Remove</button>
                        </div>
                    ` : ''}
                </div>
            `;
        }).join('');
    },
    
    async loadSessionFromFirebase(sessionId) {
        if (!this.db) return;
        
        try {
            const sessionRef = this.db.collection('sessions').doc(sessionId);
            const doc = await sessionRef.get();
            
            if (doc.exists) {
                const data = doc.data();
                // The video link is kept in a private document that only participants can read.
                let privateCfg = {};
                try { const pd = await sessionRef.collection('private').doc('config').get(); if (pd.exists) privateCfg = pd.data(); }
                catch (e) { console.warn('Could not read the private session details:', e.code || e.message); }
                data.videoUrl = privateCfg.videoUrl || data.videoUrl;   // (older sessions kept it on the main document)
                
                // Check if session has video data
                if (data.videoUrl && data.projectName) {
                    // Auto-fill the form with session data (hide URL for security)
                    document.getElementById('videoUrlInput').value = data.videoUrl;
                    document.getElementById('videoUrlInput').type = 'password'; // Hide URL from guests
                    document.getElementById('videoUrlInput').setAttribute('readonly', 'true'); // Make it readonly for guests
                    document.getElementById('projectNameInput').value = data.projectName;
                    document.getElementById('sessionNameInput').value = data.sessionName || sessionId;
                    
                    // Load timecode offset if present
                    if (data.timecodeOffset !== undefined) {
                        this.timecodeOffset = data.timecodeOffset;
                        
                        // Update the UI field
                        const hours = Math.floor(this.timecodeOffset / 3600);
                        const minutes = Math.floor((this.timecodeOffset % 3600) / 60);
                        const seconds = Math.floor(this.timecodeOffset % 60);
                        const frames = Math.round((this.timecodeOffset % 1) * this.fps);
                        const offsetTC = `${String(hours).padStart(2, '0')}:${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}:${String(frames).padStart(2, '0')}`;
                        
                        document.getElementById('timecodeOffset').value = offsetTC;
                        
                        console.log(`✅ Loaded timecode offset: ${this.timecodeOffset} (${offsetTC})`);
                    }
                    
                    // Apply viewer watermark if the host enabled it for this session
                    if (data.watermarkSize) this.setWatermarkSize(data.watermarkSize);
                    if (data.watermarkEnabled) {
                        if (data.sessionName && (!this.sessionName || this.sessionName === this.sessionId)) this.sessionName = data.sessionName;
                        this.applyWatermark(true);
                    }
                    
                    // Load drift calibration (corrects AAC/stretched-file drift for everyone)
                    if (data.driftCalibration !== undefined && data.driftCalibration !== 1.0) {
                        this.driftCalibration = data.driftCalibration;
                        localStorage.setItem('film-spotter-calibration-' + this.sessionId, this.driftCalibration.toString());
                        this.updateCalibrationStatus();
                        console.log(`✅ Loaded drift calibration: ${this.driftCalibration}`);
                    }
                    
                    // Load markers from subcollection
                    const markersSnapshot = await sessionRef.collection('markers').get();
                    if (!markersSnapshot.empty) {
                        this.storage.hitPoints = [];
                        markersSnapshot.forEach(doc => {
                            this.storage.hitPoints.push(doc.data());
                        });
                        this.storage.hitPoints.sort((a, b) => a.time - b.time);
                        localStorage.setItem('film-spotter-hitpoints-' + this.sessionId, JSON.stringify(this.storage.hitPoints));
                        console.log(`✅ Loaded ${this.storage.hitPoints.length} markers from Firebase`);
                    }
                    
                    // Load chat from subcollection
                    const chatSnapshot = await sessionRef.collection('chat').get();
                    if (!chatSnapshot.empty) {
                        this.storage.chatMessages = [];
                        chatSnapshot.forEach(doc => {
                            this.storage.chatMessages.push(doc.data());
                        });
                        this.storage.chatMessages.sort((a, b) => new Date(a.timestamp) - new Date(b.timestamp));
                        localStorage.setItem('film-spotter-chat-' + this.sessionId, JSON.stringify(this.storage.chatMessages));
                        console.log(`✅ Loaded ${this.storage.chatMessages.length} chat messages from Firebase`);
                    }
                    
                    // Refresh displays immediately
                    await this.refreshHitPoints();
                    await this.refreshChat();
                    
                    // Update timeline markers
                    if (this.updateCustomTimelineMarkers) {
                        this.updateCustomTimelineMarkers();
                    }
                    
                    this.showMessage(`✓ Joined session with ${this.storage.hitPoints.length} events`);
                    console.log('✅ Loaded session data from Firebase');
                } else {
                    console.log('ℹ️ Session exists but has no video loaded yet');
                }
            } else {
                console.log('ℹ️ New session - no data yet');
            }
        } catch (error) {
            console.error('❌ Error loading session from Firebase:', error);
        }
    },
    
    async saveSession(videoUrl, projectName) {
        const session = { videoUrl, projectName };
        localStorage.setItem('film-spotter-session', JSON.stringify(session));
        
        // Save to Firebase if connected.
        // CRITICAL: guests joining via link must NOT write session settings -
        // they would overwrite allowAllControl/password/sessionName with their
        // own hidden form's defaults (this caused "only the first guest gets
        // permissions": each joining guest reset allowAllControl to false).
        if (this.isGuestJoin) {
            console.log('👤 Guest join - skipping session settings write');
            return;
        }
        if (this.db && this.sessionId) {
            try {
                const sessionName = document.getElementById('sessionNameInput').value.trim();
                const passwordEnabled = document.getElementById('enablePassword').checked;
                const password = passwordEnabled ? document.getElementById('sessionPassword').value.trim() : null;
                const allowAllControl = document.getElementById('allowAllControl').checked;
                const watermarkEnabled = document.getElementById('enableWatermark').checked;
                const allowDecouple = document.getElementById('allowDecouple').checked;
                const sizeChoice = document.querySelector('input[name="watermarkSize"]:checked');
                const watermarkSize = sizeChoice ? sizeChoice.value : 'medium';
                
                const ownerUid = (window.FSAuth && FSAuth.uid) || null;
                const FV = firebase.firestore.FieldValue;
                const sessionRef = this.db.collection('sessions').doc(this.sessionId);
                const existing = await sessionRef.get();
                const wasProtected = existing.exists && existing.data().hasPassword === true;
                
                // Password handling: stored as a salted hash, never in the clear.
                let pw = {};          // changes to the public part (salt + flag)
                let pwHash;           // undefined = leave the stored hash alone
                if (!passwordEnabled) { pw = { hasPassword: false, pwSalt: FV.delete() }; pwHash = FV.delete(); }
                else if (password) { const salt = this.newSalt(); pw = { hasPassword: true, pwSalt: salt }; pwHash = await this.hashPassword(salt, password); }
                else if (wasProtected) { /* box ticked, nothing typed: keep the existing password */ }
                else { pw = { hasPassword: false, pwSalt: FV.delete() }; pwHash = FV.delete(); this.showMessage('No password was typed, so the session is not password protected.', true); }
                
                // PUBLIC part (anyone with the link can see it): no video link, no password
                await sessionRef.set({
                    ...(ownerUid ? { ownerUid } : {}),
                    projectName,
                    sessionName: sessionName || this.sessionId,
                    ...pw,
                    videoUrl: FV.delete(),      // older sessions kept these on the public part: remove them
                    password: FV.delete(),
                    allowAllControl: allowAllControl,
                    watermarkEnabled: watermarkEnabled,
                    watermarkSize: watermarkSize,
                    allowDecouple: allowDecouple,
                    endedAt: null,
                    createdAt: existing.exists && existing.data().createdAt ? existing.data().createdAt : FV.serverTimestamp(),
                    lastUpdated: FV.serverTimestamp()
                }, { merge: true });
                
                // PRIVATE part (participants only): the video link and the password hash
                await sessionRef.collection('private').doc('config').set({
                    videoUrl,
                    ...(pwHash !== undefined ? { pwHash } : {}),
                    updatedAt: FV.serverTimestamp()
                }, { merge: true });
                
                console.log('✅ Session metadata saved to Firebase' + (password ? ' (password protected)' : ''));
            } catch (error) {
                console.error('❌ Error saving session to Firebase:', error);
            }
        }
    },
    
    async loadVideo() {
        try {
            const videoUrl = document.getElementById('videoUrlInput').value.trim();
            const projectName = document.getElementById('projectNameInput').value.trim();
            const inputName = document.getElementById('userNameInput').value.trim();
            // Use the host-screen input if filled; otherwise PRESERVE an already-set
            // name (guests set this.userName via the guest join screen before this
            // runs - do NOT stomp it with 'Anonymous'); else fall back to Anonymous.
            const userName = inputName || this.userName || 'Anonymous';
            const sessionName = document.getElementById('sessionNameInput').value.trim();
            
            console.log('🎬 Loading video...', { videoUrl, projectName, userName, sessionName });
            
            this.userName = userName;
            localStorage.setItem('film-spotter-username', userName);
            
            // Update header badge
            const userBadge = document.getElementById('userBadge');
            if (userBadge) {
                userBadge.textContent = userName;
                console.log(`👤 Username set: ${userName}`);
            }
            
            // Store session name (friendly display name)
            // But keep the existing random session ID
            if (sessionName) {
                console.log(`📝 Session name: "${sessionName}" (ID: ${this.sessionId})`);
                this.sessionName = sessionName;
                this.saveSessionToRecents(this.sessionId, sessionName);
            }
            
            // Update header with session name only
            const displayText = sessionName || this.sessionId;
            document.getElementById('sessionNameDisplay').textContent = displayText;
            console.log(`📌 Active session: ${this.sessionId}`);
            
            if (!videoUrl) {
                alert('Please enter a video URL');
                return;
            }
        
        // Convert various video URL formats
        let finalUrl = videoUrl;
        let useIframe = false;
        
        // Handle Dropbox URLs - convert to raw content URL
        if (videoUrl.includes('dropbox.com')) {
            finalUrl = videoUrl.replace('www.dropbox.com', 'dl.dropboxusercontent.com');
            if (finalUrl.includes('dl=0')) {
                finalUrl = finalUrl.replace('dl=0', 'dl=1');
            } else if (!finalUrl.includes('dl=1')) {
                finalUrl += (finalUrl.includes('?') ? '&' : '?') + 'dl=1';
            }
            if (!finalUrl.includes('raw=1')) {
                finalUrl += '&raw=1';
            }
            console.log('Converted Dropbox URL to:', finalUrl);
        }
        
        // Handle Vimeo URLs
        if (videoUrl.includes('vimeo.com')) {
            if (!videoUrl.includes('player.vimeo.com')) {
                const vimeoId = videoUrl.split('/').filter(part => part.match(/^\d+$/))[0];
                if (vimeoId) {
                    finalUrl = `https://player.vimeo.com/video/${vimeoId}`;
                }
            }
            useIframe = true;
        }
        
        // Handle Google Drive URLs
        if (videoUrl.includes('drive.google.com')) {
            let fileId = '';
            if (videoUrl.includes('/file/d/')) {
                fileId = videoUrl.split('/file/d/')[1].split('/')[0];
            } else if (videoUrl.includes('id=')) {
                fileId = videoUrl.split('id=')[1].split('&')[0];
            }
            
            if (fileId) {
                finalUrl = `https://drive.google.com/file/d/${fileId}/preview`;
                useIframe = true;
            } else {
                alert('Could not extract Google Drive file ID. Please make sure the file is shared with "Anyone with the link"');
                return;
            }
        }
        
        const videoContainer = document.querySelector('.video-container');
        
        // For iframe-based videos (Vimeo, Google Drive)
        if (useIframe || videoUrl.includes('iframe') || videoUrl.includes('player.vimeo.com') || videoUrl.includes('preview')) {
            if (!/^https:\/\//i.test(finalUrl)) { alert('Video links must start with https://'); return; }
            videoContainer.innerHTML = `<iframe id="videoFrame" src="${esc(finalUrl)}" width="100%" height="500" frameborder="0" allow="autoplay; fullscreen; picture-in-picture" allowfullscreen></iframe><div class="timeline-markers" id="timelineMarkers"></div>`;
            alert('Video loaded! Note: Vimeo and Google Drive videos have limited controls. Frame-by-frame navigation may not work. For full features, use a Dropbox link.');
        } else {
            // Direct video file
            this.video.src = finalUrl;
            
            // Additional download protection
            this.video.controlsList = "nodownload";
            this.video.disablePictureInPicture = true;
            
            this.video.load();
            
            this.video.addEventListener('loadeddata', () => {
                console.log('Video loaded successfully');
                this.showMessage('✓ Video loaded successfully! You can now use frame-by-frame controls.');
                this.showVideoMetadata();
                
                // Update timeline markers after video loads
                if (this.updateCustomTimelineMarkers) {
                    this.updateCustomTimelineMarkers();
                }
            }, { once: true });
            
            this.video.addEventListener('error', (e) => {
                this.showMessage('Error loading video. Trying alternative format...', true);
                console.error('Video error:', e);
                
                if (videoUrl.includes('dropbox.com')) {
                    const alternativeUrl = videoUrl.replace('www.dropbox.com', 'dl.dropboxusercontent.com').replace('dl=0', 'raw=1');
                    console.log('Trying alternative URL:', alternativeUrl);
                    this.video.src = alternativeUrl;
                    this.video.controlsList = "nodownload";
                    this.video.disablePictureInPicture = true;
                    this.video.load();
                }
            }, { once: true });
        }
        
        document.getElementById('videoSetup').classList.add('hidden');
        document.getElementById('videoPlayer').classList.remove('hidden');
        document.querySelector('.sidebar').style.display = 'flex';
        document.getElementById('sessionControls').classList.remove('hidden');
        document.getElementById('headerInfo').classList.remove('hidden');
        
        // Setup custom timeline NOW that elements are visible
        console.log('🎬 Setting up custom timeline...');
        this.setupCustomTimeline();
        
        // Refresh events and chat display after video loads (important for guests)
        await this.refreshHitPoints();
        await this.refreshChat();
        
        // Save the session FIRST (it records the owner, which the database rules use to recognise the host),
        // then register this user as a participant.
        await this.saveSession(videoUrl, projectName);
        await this.registerParticipant();
        } catch (error) {
            console.error('❌ Error loading video:', error);
            alert(`Error loading video: ${error.message}`);
        }
    },
    
    async registerParticipant() {
        if (!this.db || !this.sessionId || !this.userName) return false;
        
        // Use consistent ID based on username + a per-browser suffix.
        // The suffix persists in localStorage so refresh-rejoin still matches
        // the same doc, but two different people with the same name (or two
        // browsers) no longer collapse into one participant.
        let browserSuffix = localStorage.getItem('film-spotter-browser-id');
        if (!browserSuffix) {
            browserSuffix = Math.random().toString(36).substr(2, 6);
            localStorage.setItem('film-spotter-browser-id', browserSuffix);
        }
        // With accounts on, the participant id IS the person's identity (this is what the database rules check).
        const participantId = (window.FSAuth && FSAuth.uid) ? FSAuth.uid
            : `user-${this.userName.toLowerCase().replace(/[^a-z0-9]/g, '-')}-${browserSuffix}`;
        this.myParticipantId = participantId;
        console.log(`🪪 Registering with participantId: ${participantId} (name: "${this.userName}", suffix: ${browserSuffix})`);
        
        try {
            // Check if WE already have a participant doc (page refresh / reconnect).
            // CRITICAL: preserves host status + permissions instead of demoting on rejoin.
            const myDocRef = this.db.collection('sessions').doc(this.sessionId)
                .collection('participants').doc(participantId);
            const existingDoc = await myDocRef.get();
            
            if (existingDoc.exists) {
                // REJOINING - keep existing role and permissions, just refresh presence
                const existing = existingDoc.data();
                await myDocRef.update({
                    name: this.userName,
                    lastSeen: firebase.firestore.FieldValue.serverTimestamp()
                });
                
                this.isHost = existing.isHost || false;
                this.canMark = existing.canMark !== false;
                this.canChat = existing.canChat !== false;
                this.canControl = existing.canControl !== false;
                this.canCopyLink = existing.canCopyLink !== false;
                
                console.log(`🔁 Rejoined as existing participant: ${this.userName} - Host: ${this.isHost} (role preserved)`);
            } else {
                // NEW participant - compute role and permissions
                // Check if this is the first participant (they become host)
                // Check session settings for allowAllControl
                const sessionDoc = await this.db.collection('sessions').doc(this.sessionId).get();
                // The session's owner is the host. (Without accounts: whoever is first in the list.)
                let isFirstParticipant;
                if (window.FSAuth && FSAuth.uid && sessionDoc.exists && sessionDoc.data().ownerUid) {
                    isFirstParticipant = sessionDoc.data().ownerUid === FSAuth.uid;
                } else {
                    const participantsSnapshot = await this.db.collection('sessions').doc(this.sessionId)
                        .collection('participants').get();
                    isFirstParticipant = participantsSnapshot.empty;
                }
                const allowAllControl = sessionDoc.exists ? sessionDoc.data().allowAllControl : false;
                
                // Host always gets all permissions
                // Guests get permissions based on allowAllControl setting
                const permissions = isFirstParticipant ? {
                    canMark: true,
                    canChat: true,
                    canControl: true
                } : {
                    canMark: allowAllControl,
                    canChat: allowAllControl,
                    canControl: allowAllControl
                };
                
                await myDocRef.set({
                    id: participantId,
                    uid: (window.FSAuth && FSAuth.uid) || null,
                    name: this.userName,
                    joinedAt: firebase.firestore.FieldValue.serverTimestamp(),
                    lastSeen: firebase.firestore.FieldValue.serverTimestamp(),
                    isHost: isFirstParticipant,
                    ...(this.joinProof ? { pwProof: this.joinProof } : {}),
                    ...permissions
                }, { merge: true });
                
                // Store our role locally
                this.isHost = isFirstParticipant;
                this.canMark = permissions.canMark;
                this.canChat = permissions.canChat;
                this.canControl = permissions.canControl;
                
                console.log(`✅ Registered as participant: ${this.userName} (${participantId}) - Host: ${isFirstParticipant}, Permissions:`, permissions);
            }
            
            // Clear any existing heartbeat
            if (this.participantHeartbeat) {
                clearInterval(this.participantHeartbeat);
            }
            // Update lastSeen every 10 seconds to show active status (SERVER time - no clock skew)
            this.participantHeartbeat = setInterval(async () => {
                try {
                    await this.db.collection('sessions').doc(this.sessionId)
                        .collection('participants').doc(participantId).update({
                            lastSeen: firebase.firestore.FieldValue.serverTimestamp()
                        });
                    console.log(`💓 Heartbeat sent for ${this.userName}`);
                } catch (error) {
                    console.error('❌ Heartbeat error:', error);
                }
            }, 10000);
            
            // Immediately refresh participants display
            await this.refreshParticipants();
            
            console.log(`✅ Registered as participant: ${this.userName} (${participantId})`);
        } catch (error) {
            console.error('❌ Error registering participant:', error);
            this.lastJoinError = error;
            return false;
        }
        // We are in: from now on the live listeners may start.
        this.listenersAllowed = true;
        if (this.unsubscribeListeners.length === 0) this.setupFirebaseListeners();
        if (this.voice && this.voice.watchCall) this.voice.watchCall();
        return true;
    },
    
    async refreshParticipants() {
        if (!this.db || !this.sessionId) return;
        
        try {
            const snapshot = await this.db.collection('sessions').doc(this.sessionId)
                .collection('participants').get();
            
            const participants = [];
            
            const toMillisSafe = (ls) => {
                if (!ls) return null;
                if (typeof ls.toMillis === 'function') return ls.toMillis();
                if (typeof ls === 'number') return ls;
                return null;
            };
            
            // Skew-free: compare against newest server heartbeat, not local clock
            let newestSeen = 0;
            snapshot.forEach(doc => {
                const t = toMillisSafe(doc.data().lastSeen);
                if (t && t > newestSeen) newestSeen = t;
            });
            
            snapshot.forEach(doc => {
                const data = doc.data();
                const lastSeenTime = toMillisSafe(data.lastSeen);
                
                // Pending/no timestamp = active; otherwise within 35s of newest heartbeat
                if (lastSeenTime === null || (newestSeen - lastSeenTime) < 35000) {
                    participants.push(Object.assign({ id: doc.id }, data));
                }
            });
            
            this.updateParticipantsPanel(participants);
            console.log(`👥 Refreshed participants: ${participants.length} active`);
        } catch (error) {
            console.error('❌ Error refreshing participants:', error);
        }
    },
    
    updateFPS() {
        this.fps = parseFloat(document.getElementById('fpsSelect').value);
        this.updateTimecode();
    },
    
    async detectFrameRate() {
        // Try to detect frame rate by measuring frame intervals
        const video = this.video;
        if (!video || video.readyState < 2) return;
        
        return new Promise((resolve) => {
            let frameTimes = [];
            let frameCount = 0;
            const maxSamples = 30;
            
            const measureFrame = () => {
                if (frameCount >= maxSamples) {
                    // Calculate average frame interval
                    const intervals = [];
                    for (let i = 1; i < frameTimes.length; i++) {
                        intervals.push(frameTimes[i] - frameTimes[i-1]);
                    }
                    const avgInterval = intervals.reduce((a, b) => a + b, 0) / intervals.length;
                    const detectedFPS = 1000 / avgInterval;
                    
                    // Round to common frame rates
                    const commonFPS = [23.976, 24, 25, 29.97, 30, 50, 60];
                    let closestFPS = commonFPS[0];
                    let minDiff = Math.abs(detectedFPS - closestFPS);
                    
                    for (let fps of commonFPS) {
                        const diff = Math.abs(detectedFPS - fps);
                        if (diff < minDiff) {
                            minDiff = diff;
                            closestFPS = fps;
                        }
                    }
                    
                    this.detectedFPS = closestFPS;
                    this.fps = closestFPS;
                    
                    // Update UI
                    document.getElementById('fpsSelect').value = closestFPS;
                    document.getElementById('metaFrameRate').textContent = 
                        `Detected Frame Rate: ${closestFPS} fps (auto-detected)`;
                    
                    console.log('Detected frame rate:', closestFPS);
                    video.pause();
                    video.currentTime = 0;
                    resolve(closestFPS);
                    return;
                }
                
                frameTimes.push(performance.now());
                frameCount++;
                requestAnimationFrame(measureFrame);
            };
            
            // Start playback to measure frames
            video.currentTime = 1; // Skip to 1 second to avoid any intro issues
            video.play();
            requestAnimationFrame(measureFrame);
            
            // Timeout after 3 seconds
            setTimeout(() => {
                video.pause();
                video.currentTime = 0;
                resolve(30); // Default to 30
            }, 3000);
        });
    },
    
    showVideoMetadata() {
        const video = this.video;
        const metadata = document.getElementById('videoMetadata');
        
        if (video.videoWidth && video.videoHeight) {
            document.getElementById('metaResolution').textContent = 
                `Resolution: ${video.videoWidth} × ${video.videoHeight}`;
        }
        
        if (video.duration) {
            const duration = video.duration;
            const hours = Math.floor(duration / 3600);
            const minutes = Math.floor((duration % 3600) / 60);
            const seconds = Math.floor(duration % 60);
            document.getElementById('metaDuration').textContent = 
                `Duration: ${hours}:${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`;
        }
        
        // Try to get codec info from video element
        const codecElement = document.getElementById('metaCodec');
        const colorSpaceElement = document.getElementById('metaColorSpace');
        
        // HTML5 video has limited metadata exposure
        try {
            // Check if video has source with type attribute
            const source = video.querySelector('source');
            if (source && source.type) {
                codecElement.textContent = `Codec: ${source.type}`;
            } else if (video.src) {
                // Infer from file extension
                const ext = video.src.split('.').pop().split('?')[0].toLowerCase();
                const codecMap = {
                    'mp4': 'H.264 / AAC',
                    'webm': 'VP8 / VP9',
                    'mov': 'ProRes / H.264',
                    'mxf': 'DNxHD / ProRes'
                };
                codecElement.textContent = `Codec: ${codecMap[ext] || 'Unknown'}`;
            } else {
                codecElement.textContent = 'Codec: Unknown';
            }
        } catch (e) {
            codecElement.textContent = 'Codec: Unknown';
        }
        
        // Try to get color space from video color metadata
        try {
            // Modern browsers expose videoColorSpace on some video elements
            if (video.videoWidth && video.videoHeight) {
                // Check for VideoColorSpace API (newer Chrome/Edge)
                if (typeof VideoColorSpace !== 'undefined' && video.getVideoPlaybackQuality) {
                    // Attempt to access color space info
                    const tracks = video.videoTracks;
                    if (tracks && tracks.length > 0) {
                        colorSpaceElement.textContent = 'Color Space: Available in video metadata';
                    } else {
                        // Most common defaults based on resolution
                        const isHD = video.videoHeight >= 720;
                        const is4K = video.videoHeight >= 2160;
                        
                        if (is4K) {
                            colorSpaceElement.textContent = 'Color Space: Likely Rec.2020 or Rec.709 (4K)';
                        } else if (isHD) {
                            colorSpaceElement.textContent = 'Color Space: Likely Rec.709 (HD)';
                        } else {
                            colorSpaceElement.textContent = 'Color Space: Likely Rec.601 (SD)';
                        }
                    }
                } else {
                    // Fallback: infer from resolution
                    const isHD = video.videoHeight >= 720;
                    const is4K = video.videoHeight >= 2160;
                    
                    if (is4K) {
                        colorSpaceElement.textContent = 'Color Space: Inferred Rec.2020/709 (4K)';
                    } else if (isHD) {
                        colorSpaceElement.textContent = 'Color Space: Inferred Rec.709 (HD)';
                    } else {
                        colorSpaceElement.textContent = 'Color Space: Inferred Rec.601 (SD)';
                    }
                }
            } else {
                colorSpaceElement.textContent = 'Color Space: Not available';
            }
        } catch (e) {
            colorSpaceElement.textContent = 'Color Space: Browser does not expose this data';
        }
        
        metadata.style.display = 'block';
    },
    
    toggleMetadata() {
        const content = document.getElementById('metadataContent');
        const icon = document.getElementById('metadataToggleIcon');
        
        if (content.classList.contains('hidden')) {
            content.classList.remove('hidden');
            icon.textContent = '▼';
        } else {
            content.classList.add('hidden');
            icon.textContent = '▶';
        }
    },
    
    togglePlayPause() {
        if (!this.canControl && !this.decoupled) {
            this.showMessage('⛔ You do not have permission to control playback', true);
            return;
        }
        if (this.video.paused) {
            this.video.play();
        } else {
            this.video.pause();
        }
        // Sync playback state to Firebase
        this.syncPlaybackState();
    },
    
    skipBack() {
        if (!this.canControl && !this.decoupled) {
            this.showMessage('⛔ You do not have permission to control playback', true);
            return;
        }
        this.video.currentTime = Math.max(0, this.video.currentTime - 5);
        this.syncPlaybackState();
    },
    
    skipForward() {
        if (!this.canControl && !this.decoupled) {
            this.showMessage('⛔ You do not have permission to control playback', true);
            return;
        }
        this.video.currentTime = Math.min(this.video.duration, this.video.currentTime + 5);
        this.syncPlaybackState();
    },
    
    setVolume(value) {
        this.video.volume = value / 100;
    },
    
    toggleFullscreen() {
        const videoContainer = document.querySelector('.video-container');
        
        // Check if already in fullscreen
        const isFullscreen = document.fullscreenElement || 
                           document.webkitFullscreenElement || 
                           document.mozFullScreenElement ||
                           document.msFullscreenElement;
        
        if (!isFullscreen) {
            // Request fullscreen with vendor prefixes
            if (videoContainer.requestFullscreen) {
                videoContainer.requestFullscreen().catch(err => {
                    console.error('Fullscreen error:', err);
                    this.showMessage('⚠️ Fullscreen not supported on this browser', true);
                });
            } else if (videoContainer.webkitRequestFullscreen) {
                videoContainer.webkitRequestFullscreen();
            } else if (videoContainer.mozRequestFullScreen) {
                videoContainer.mozRequestFullScreen();
            } else if (videoContainer.msRequestFullscreen) {
                videoContainer.msRequestFullscreen();
            } else {
                this.showMessage('⚠️ Fullscreen not supported on this browser', true);
            }
        } else {
            // Exit fullscreen with vendor prefixes
            if (document.exitFullscreen) {
                document.exitFullscreen();
            } else if (document.webkitExitFullscreen) {
                document.webkitExitFullscreen();
            } else if (document.mozCancelFullScreen) {
                document.mozCancelFullScreen();
            } else if (document.msExitFullscreen) {
                document.msExitFullscreen();
            }
        }
    },
    
    previousFrame() {
        if (!this.canControl && !this.decoupled) {
            this.showMessage('⛔ You do not have permission to control playback', true);
            return;
        }
        this.video.pause();
        const frameDuration = 1 / this.fps;
        this.video.currentTime = Math.max(0, this.video.currentTime - frameDuration);
        
        // Debounce sync - only sync after user stops pressing
        clearTimeout(this.frameSyncTimeout);
        this.frameSyncTimeout = setTimeout(() => {
            this.syncPlaybackState();
        }, 300); // Sync after 300ms of no frame nudging
    },
    
    nextFrame() {
        if (!this.canControl && !this.decoupled) {
            this.showMessage('⛔ You do not have permission to control playback', true);
            return;
        }
        this.video.pause();
        const frameDuration = 1 / this.fps;
        this.video.currentTime = Math.min(this.video.duration, this.video.currentTime + frameDuration);
        
        // Debounce sync - only sync after user stops pressing
        clearTimeout(this.frameSyncTimeout);
        this.frameSyncTimeout = setTimeout(() => {
            this.syncPlaybackState();
        }, 300); // Sync after 300ms of no frame nudging
    },
    
    // ---- Decouple (unsync) ----
    updateDecoupleUI() {
        const btn = document.getElementById('decoupleBtn');
        const banner = document.getElementById('decoupleBanner');
        const canUse = this.allowDecouple || this.isHost;
        if (btn) {
            btn.classList.toggle('hidden', !canUse && !this.decoupled);
            // Yellow = in sync with the session. Blue (same blue as the play button) = watching on your own.
            btn.classList.toggle('sync-on', !this.decoupled);
            btn.classList.toggle('sync-off', this.decoupled);
            const label = btn.querySelector('.lbl-text');
            if (label) label.textContent = this.decoupled ? 'Unsynced' : 'Synced';
            btn.title = this.decoupled ? 'Resync to the session' : 'Unsync: watch on your own. Markers and chat still sync.';
        }
        if (banner) banner.classList.toggle('hidden', !this.decoupled);
        const hostSwitch = document.getElementById('allowDecoupleLive');
        if (hostSwitch) hostSwitch.checked = !!this.allowDecouple;
    },

    toggleDecouple() {
        if (this.decoupled) { this.resync(); return; }
        if (!this.allowDecouple && !this.isHost) {
            this.showMessage('The host has turned off unsyncing for this session.', true);
            return;
        }
        this.decoupled = true;
        this.updateDecoupleUI();
        this.showMessage('Unsynced: you are watching on your own. Markers and chat still sync.');
    },

    async resync() {
        this.decoupled = false;
        this.updateDecoupleUI();
        if (!this.db || !this.sessionId || !this.video) return;
        try {
            const doc = await this.db.collection('sessions').doc(this.sessionId).get();
            const ps = doc.exists ? doc.data().playbackState : null;
            if (ps && typeof ps.currentTime === 'number') {
                let t = ps.currentTime;
                // If the group is playing, catch up to where it is now (capped, in case clocks differ)
                if (ps.isPlaying && ps.timestamp) t += Math.min(10, Math.max(0, (Date.now() - ps.timestamp) / 1000));
                this.video.currentTime = t;
                if (ps.isPlaying) { this.video.play().catch(e => console.log('Play blocked:', e)); }
                else { this.video.pause(); }
            }
            this.showMessage('Resynced with the session');
        } catch (error) {
            console.error('❌ Resync failed:', error);
            this.showMessage('Could not resync. Check your connection.', true);
        }
    },

    async setAllowDecouple(enabled) {
        if (!this.isHost) return;
        this.allowDecouple = !!enabled;
        this.updateDecoupleUI();
        if (!this.db || !this.sessionId) return;
        try {
            await this.db.collection('sessions').doc(this.sessionId).set({ allowDecouple: this.allowDecouple }, { merge: true });
            this.showMessage(this.allowDecouple ? 'Viewers can now unsync' : 'Unsyncing turned off for viewers');
        } catch (error) {
            console.error('❌ Error saving allowDecouple:', error);
        }
    },

    /** Small rolling record of playback instructions sent/received, included in "Copy call info". */
    logPlay(kind, ps) {
        this.playLog = this.playLog || [];
        this.playLog.push({ t: new Date().toISOString().slice(11, 23), kind, by: ps && ps.updatedBy, at: ps && Math.round(ps.currentTime * 100) / 100, playing: ps && ps.isPlaying, me: this.userName, unsynced: !!this.decoupled });
        if (this.playLog.length > 40) this.playLog.shift();
    },

    async syncPlaybackState() {
        if (this.decoupled) { this.logPlay('not-sent (unsynced)', { updatedBy: this.userName, currentTime: this.video && this.video.currentTime, isPlaying: this.video && !this.video.paused }); return; } // Unsynced: don't broadcast my playback
        if (!this.db || !this.sessionId) return;
        
        try {
            const state = { isPlaying: !this.video.paused, currentTime: this.video.currentTime, updatedBy: this.userName, timestamp: Date.now() };
            this._lastPlaybackStamp = state.timestamp;   // my own instruction is never re-applied to me
            this.logPlay('sent', state);
            await this.db.collection('sessions').doc(this.sessionId).set({ playbackState: state }, { merge: true });
        } catch (error) {
            console.error('❌ Error syncing playback:', error);
        }
    },
    
    async syncOffsetToFirebase() {
        if (!this.db || !this.sessionId) return;
        
        try {
            await this.db.collection('sessions').doc(this.sessionId).set({
                timecodeOffset: this.timecodeOffset
            }, { merge: true });
            console.log('✅ Timecode offset synced to Firebase');
        } catch (error) {
            console.error('❌ Error syncing offset:', error);
        }
    },
    
    formatTimecode(videoTime) {
        // Convert raw video time to display timecode, applying drift calibration + offset.
        // Used by the timeline hover tooltip and time displays.
        const time = Math.max(0, (videoTime * this.driftCalibration) + this.timecodeOffset);
        const hours = Math.floor(time / 3600);
        const minutes = Math.floor((time % 3600) / 60);
        const seconds = Math.floor(time % 60);
        const frames = Math.min(Math.floor(this.fps) - 1, Math.round((time % 1) * this.fps));
        const separator = this.useDropFrame ? ';' : ':';
        return `${String(hours).padStart(2, '0')}:${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}${separator}${String(frames).padStart(2, '0')}`;
    },
    
    updateTimecode() {
        // Apply drift calibration (corrects for AAC/stretched files playing at variant speed)
        let time = Math.max(0, (this.video.currentTime * this.driftCalibration) + this.timecodeOffset); // Prevent negative time
        
        if (this.useDropFrame && (this.fps === 29.97 || this.fps === 59.94)) {
            // Drop-frame timecode calculation for 29.97 or 59.94
            // Drop 2 frames every minute except every 10th minute
            const dropFrames = this.fps === 59.94 ? 4 : 2;
            const framesPerHour = Math.round(this.fps * 3600);
            const framesPer24Hours = framesPerHour * 24;
            const framesPer10Minutes = Math.round(this.fps * 600);
            const framesPerMinute = Math.round(this.fps * 60) - dropFrames;
            
            let totalFrames = Math.round(time * this.fps);
            
            // Calculate drop-frame timecode
            const d = Math.floor(totalFrames / framesPer10Minutes);
            const m = totalFrames % framesPer10Minutes;
            
            if (m > dropFrames) {
                totalFrames += dropFrames * 9 * d + dropFrames * Math.floor((m - dropFrames) / framesPerMinute);
            } else {
                totalFrames += dropFrames * 9 * d;
            }
            
            const fps = Math.round(this.fps);
            const frames = totalFrames % fps;
            const seconds = Math.floor(totalFrames / fps) % 60;
            const minutes = Math.floor(totalFrames / (fps * 60)) % 60;
            const hours = Math.floor(totalFrames / (fps * 3600));
            
            // Use semicolons for drop-frame
            const timecode = `${String(hours).padStart(2, '0')}:${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')};${String(frames).padStart(2, '0')}`;
            document.getElementById('timecode').textContent = timecode;
            this.updateTcOverlay(timecode);
        } else {
            // Non-drop-frame timecode
            const hours = Math.floor(time / 3600);
            const minutes = Math.floor((time % 3600) / 60);
            const seconds = Math.floor(time % 60);
            const frames = Math.min(Math.floor(this.fps) - 1, Math.round((time % 1) * this.fps));

            const timecode = `${String(hours).padStart(2, '0')}:${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}:${String(frames).padStart(2, '0')}`;
            document.getElementById('timecode').textContent = timecode;
            this.updateTcOverlay(timecode);
        }
    },

    updateTcOverlay(timecode) {
        if (!this.tcOverlayEnabled) return;
        const overlay = document.getElementById('tcOverlay');
        if (overlay) overlay.textContent = timecode;
    },

    setWatermarkSize(size) {
        const sizes = {
            small:  'clamp(11px, 1.6vw, 18px)',
            medium: 'clamp(14px, 2.2vw, 26px)',
            large:  'clamp(20px, 3.4vw, 40px)',
            xlarge: 'clamp(28px, 5vw, 64px)'
        };
        if (!sizes[size]) size = 'medium';
        this.watermarkSize = size;
        const wm = document.getElementById('viewerWatermark');
        if (wm) wm.style.fontSize = sizes[size];
    },

    applyWatermark(enabled) {
        this.watermarkEnabled = enabled;
        const wm = document.getElementById('viewerWatermark');
        if (!wm) return;
        this.setWatermarkSize(this.watermarkSize);

        if (enabled) {
            // Each viewer sees THEIR OWN name - that's what makes it forensic:
            // any screen recording carries the recorder's identity.
            const sessionLabel = this.sessionName || this.sessionId || '';
            wm.textContent = '';
            wm.appendChild(document.createTextNode(this.userName || 'Viewer'));
            wm.appendChild(document.createElement('br'));
            const wmSub = document.createElement('span');
            wmSub.style.cssText = 'font-size: 0.7em; font-weight: 400;';
            wmSub.textContent = sessionLabel;
            wm.appendChild(wmSub);
            wm.classList.remove('hidden');

            // Slow position drift (~every 30s) defeats static crop/blur removal
            if (this.watermarkDriftInterval) clearInterval(this.watermarkDriftInterval);
            const drift = () => {
                wm.style.top = (15 + Math.random() * 55) + '%';   // 15-70%
                wm.style.left = (10 + Math.random() * 55) + '%';  // 10-65%
            };
            drift();
            this.watermarkDriftInterval = setInterval(drift, 30000);

            console.log(`🔏 Viewer watermark ON: ${this.userName}`);
        } else {
            wm.classList.add('hidden');
            if (this.watermarkDriftInterval) {
                clearInterval(this.watermarkDriftInterval);
                this.watermarkDriftInterval = null;
            }
            console.log('🔏 Viewer watermark OFF');
        }
    },

    toggleTcOverlay() {
        this.tcOverlayEnabled = !this.tcOverlayEnabled;
        const overlay = document.getElementById('tcOverlay');
        const btn = document.getElementById('tcOverlayBtn');

        if (this.tcOverlayEnabled) {
            if (overlay) overlay.classList.remove('hidden');
            if (btn) { btn.classList.add('active'); }
            this.updateTimecode(); // Populate immediately
            this.showMessage('✓ Timecode overlay on (visible in fullscreen too)');
        } else {
            if (overlay) overlay.classList.add('hidden');
            if (btn) { btn.classList.remove('active'); }
            this.showMessage('Timecode overlay off');
        }

        localStorage.setItem('film-spotter-tc-overlay', this.tcOverlayEnabled ? '1' : '0');
    },
    
    toggleDropFrame() {
        this.useDropFrame = document.getElementById('dropFrame').checked;
        this.updateTimecode();
        
        if (this.useDropFrame) {
            if (this.fps !== 29.97 && this.fps !== 59.94) {
                this.showMessage('⚠️ Drop-frame is typically only used with 29.97 or 59.94 fps', false);
            } else {
                this.showMessage('✓ Drop-frame timecode enabled');
            }
        } else {
            this.showMessage('✓ Non-drop-frame timecode');
        }
    },
    
    updateMarkerTypes() {
        const deptSelect = document.getElementById('departmentSelect');
        const markerSelect = document.getElementById('markerType');
        const musicMetadata = document.getElementById('musicMetadata');
        const selectedDept = deptSelect.value;
        
        // Show/hide music metadata based on department
        if (selectedDept === 'music') {
            musicMetadata.classList.remove('hidden');
            // Kick off auto-iterate pre-fill (e.g. "1m01_In" ready to go)
            if (this.autoIterateCues) {
                setTimeout(() => this.applyAutoCue(), 0); // after dropdown repopulates below
            }
        } else {
            musicMetadata.classList.add('hidden');
        }
        
        // Clear and repopulate marker dropdown
        markerSelect.innerHTML = '';
        
        if (selectedDept === 'global') {
            // Show ALL markers from ALL departments
            this.currentDepartment = 'music'; // Default to music for saving
            
            const allMarkers = [];
            Object.keys(this.departments).forEach(deptKey => {
                this.departments[deptKey].markers.forEach(marker => {
                    // Avoid duplicates
                    if (!allMarkers.find(m => m.value === marker.value)) {
                        allMarkers.push(marker);
                    }
                });
            });
            
            // Sort alphabetically but put "Note" first
            allMarkers.sort((a, b) => {
                if (a.value === 'note') return -1;
                if (b.value === 'note') return 1;
                return a.label.localeCompare(b.label);
            });
            
            allMarkers.forEach(marker => {
                const option = document.createElement('option');
                option.value = marker.value;
                option.textContent = marker.label;
                markerSelect.appendChild(option);
            });
        } else {
            // Show markers for selected department
            this.currentDepartment = selectedDept;
            const markers = this.departments[selectedDept].markers;
            
            markers.forEach(marker => {
                const option = document.createElement('option');
                option.value = marker.value;
                option.textContent = marker.label;
                markerSelect.appendChild(option);
            });
        }
    },
    
    handleDepartmentFilter(clicked) {
        const globalCheck = document.getElementById('filter-global');
        const musicCheck = document.getElementById('filter-music');
        const soundCheck = document.getElementById('filter-sound');
        const vfxCheck = document.getElementById('filter-vfx');
        const editCheck = document.getElementById('filter-edit');
        const colorCheck = document.getElementById('filter-color');
        
        // If Global was clicked and is now checked, uncheck all others
        if (clicked === 'global' && globalCheck.checked) {
            musicCheck.checked = false;
            soundCheck.checked = false;
            vfxCheck.checked = false;
            editCheck.checked = false;
            colorCheck.checked = false;
            this.activeFilters = ['global'];
        } else {
            // Build active filters array from checked boxes
            this.activeFilters = [];
            
            if (musicCheck.checked) this.activeFilters.push('music');
            if (soundCheck.checked) this.activeFilters.push('sound');
            if (vfxCheck.checked) this.activeFilters.push('vfx');
            if (editCheck.checked) this.activeFilters.push('edit');
            if (colorCheck.checked) this.activeFilters.push('color');
            
            // If any specific department is checked, uncheck Global
            if (this.activeFilters.length > 0) {
                globalCheck.checked = false;
            } else {
                // If nothing is checked, default to Global
                globalCheck.checked = true;
                this.activeFilters = ['global'];
            }
        }
        
        console.log('Active filters:', this.activeFilters);
        this.refreshHitPoints();
    },
    
    updateTimecodeOffset() {
        const input = document.getElementById('timecodeOffset').value.trim();
        if (!input) {
            this.timecodeOffset = 0;
            this.updateTimecode();
            this.recalculateEventTimecodes();
            this.syncOffsetToFirebase();
            return;
        }
        
        // Parse timecode format HH:MM:SS:FF
        const parts = input.split(':');
        if (parts.length === 4) {
            const hours = parseInt(parts[0]) || 0;
            const minutes = parseInt(parts[1]) || 0;
            const seconds = parseInt(parts[2]) || 0;
            const frames = parseInt(parts[3]) || 0;
            
            // Calculate offset in seconds with precise frame calculation
            this.timecodeOffset = hours * 3600 + minutes * 60 + seconds + (frames / this.fps);
            
            // Save to localStorage
            localStorage.setItem('film-spotter-offset-' + this.sessionId, this.timecodeOffset.toString());
            
            this.updateTimecode();
            this.recalculateEventTimecodes();
            this.syncOffsetToFirebase();
            
            // Show what we actually set it to
            const verifyTime = this.timecodeOffset;
            const vHours = Math.floor(verifyTime / 3600);
            const vMinutes = Math.floor((verifyTime % 3600) / 60);
            const vSeconds = Math.floor(verifyTime % 60);
            const vFrames = Math.round((verifyTime % 1) * this.fps);
            const verifyTC = `${String(vHours).padStart(2, '0')}:${String(vMinutes).padStart(2, '0')}:${String(vSeconds).padStart(2, '0')}:${String(vFrames).padStart(2, '0')}`;
            
            this.showMessage('✓ Timecode offset updated - event timecodes recalculated');
        } else {
            alert('Invalid timecode format. Use HH:MM:SS:FF (e.g., 01:26:18:10)');
        }
    },
    
    recalculateEventTimecodes() {
        // Recalculate timecodes for all events that haven't been manually edited
        let updatedCount = 0;
        this.storage.hitPoints.forEach(hp => {
            if (!hp.manuallyEditedTimecode) {
                // Recalculate timecode from video time (with drift calibration) + offset
                const totalSeconds = (hp.time * this.driftCalibration) + this.timecodeOffset;
                const hours = Math.floor(totalSeconds / 3600);
                const minutes = Math.floor((totalSeconds % 3600) / 60);
                const seconds = Math.floor(totalSeconds % 60);
                const frames = Math.round((totalSeconds % 1) * this.fps);
                
                const separator = this.useDropFrame ? ';' : ':';
                hp.timecode = `${String(hours).padStart(2, '0')}:${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}${separator}${String(frames).padStart(2, '0')}`;
                updatedCount++;
            }
        });
        
        if (updatedCount > 0) {
            this.saveStoredData();
            this.refreshHitPoints();
        }
    },
    
    calibrateDrift() {
        // Calibrate timecode against burn-in to correct AAC/stretched-file drift.
        // Shows a floating panel (bottom-right) so the burn-in stays visible while typing.
        if (!this.video || !this.video.currentTime) {
            alert('Load a video and navigate to a frame with a visible burn-in timecode first.\n\nTip: Pick a frame late in the video for the most accurate calibration.');
            return;
        }
        
        if (this.video.currentTime < 60) {
            if (!confirm('You are less than 1 minute into the video. Calibration is more accurate later in the video.\n\nCalibrate anyway?')) {
                return;
            }
        }
        
        this.showCalibrationPanel();
    },
    
    showCalibrationPanel() {
        // Remove existing panel if any
        this.hideCalibrationPanel();
        
        // Freeze the video time at the moment the panel opens
        this.calibrationCapturedTime = this.video.currentTime;
        this.video.pause();
        
        const panel = document.createElement('div');
        panel.id = 'calibrationPanel';
        panel.style.cssText = 'position: fixed; bottom: 80px; right: 20px; background: #1a1a1a; border: 1px solid #4a9eff; border-radius: 8px; padding: 16px; z-index: 10000; box-shadow: 0 4px 20px rgba(0,0,0,0.6); width: 280px;';
        
        panel.innerHTML = `
            <div style="font-size: 13px; font-weight: 600; color: #4a9eff; margin-bottom: 8px;">Calibrate to Burn-in</div>
            <div style="font-size: 11px; color: #b0b0b0; margin-bottom: 10px; line-height: 1.4;">Read the burn-in timecode on the paused frame and enter it below. The video stays visible.</div>
            <input type="text" id="calibrationTcInput" placeholder="HH:MM:SS:FF or 8 digits" 
                   style="width: 100%; box-sizing: border-box; padding: 8px; background: #0d0d0d; border: 1px solid #404040; border-radius: 4px; color: #e0e0e0; font-family: monospace; font-size: 14px; margin-bottom: 10px;" />
            <div style="display: flex; gap: 8px;">
                <button class="btn" onclick="app.applyCalibration()" style="flex: 1; font-size: 12px; padding: 6px;">Apply</button>
                <button class="btn btn-secondary" onclick="app.hideCalibrationPanel()" style="flex: 1; font-size: 12px; padding: 6px;">Cancel</button>
            </div>
        `;
        
        document.body.appendChild(panel);
        
        // Focus the input, and allow Enter to apply / Escape to cancel
        const input = document.getElementById('calibrationTcInput');
        input.focus();
        input.addEventListener('keydown', (e) => {
            e.stopPropagation(); // Don't trigger app keyboard shortcuts
            if (e.key === 'Enter') {
                e.preventDefault();
                this.applyCalibration();
            } else if (e.key === 'Escape') {
                e.preventDefault();
                this.hideCalibrationPanel();
            }
        });
    },
    
    hideCalibrationPanel() {
        const panel = document.getElementById('calibrationPanel');
        if (panel) panel.remove();
    },
    
    applyCalibration() {
        const inputEl = document.getElementById('calibrationTcInput');
        if (!inputEl) return;
        
        let tc = inputEl.value.trim();
        if (!tc) {
            inputEl.style.borderColor = '#ff4444';
            return;
        }
        
        let hours, minutes, seconds, frames;
        
        if (/^\d{8}$/.test(tc)) {
            hours = parseInt(tc.substring(0, 2)) || 0;
            minutes = parseInt(tc.substring(2, 4)) || 0;
            seconds = parseInt(tc.substring(4, 6)) || 0;
            frames = parseInt(tc.substring(6, 8)) || 0;
        } else {
            const parts = tc.split(/[:;]/);
            if (parts.length !== 4) {
                inputEl.style.borderColor = '#ff4444';
                this.showMessage('Invalid timecode format. Use HH:MM:SS:FF or 8 digits', true);
                return;
            }
            hours = parseInt(parts[0]) || 0;
            minutes = parseInt(parts[1]) || 0;
            seconds = parseInt(parts[2]) || 0;
            frames = parseInt(parts[3]) || 0;
        }
        
        const burnInSeconds = hours * 3600 + minutes * 60 + seconds + (frames / this.fps);
        const expectedElapsed = burnInSeconds - this.timecodeOffset; // Where burn-in says we are
        // Use the frame time captured when the panel opened (video was paused then)
        const actualElapsed = this.calibrationCapturedTime || this.video.currentTime;
        
        if (expectedElapsed <= 0) {
            inputEl.style.borderColor = '#ff4444';
            this.showMessage('That timecode is before the start offset. Check your Start Timecode Offset.', true);
            return;
        }
        
        this.driftCalibration = expectedElapsed / actualElapsed;
        
        // Save to localStorage per session
        localStorage.setItem('film-spotter-calibration-' + this.sessionId, this.driftCalibration.toString());
        
        // Sync to Firebase so all participants get corrected timecodes
        this.syncCalibrationToFirebase();
        
        // Update everything
        this.updateTimecode();
        this.recalculateEventTimecodes();
        this.updateCalibrationStatus();
        this.hideCalibrationPanel();
        
        const driftPercent = ((this.driftCalibration - 1) * 100).toFixed(4);
        this.showMessage(`✓ Calibrated! Drift correction: ${driftPercent}%`);
        console.log(`🎯 Drift calibration set: ${this.driftCalibration} (${driftPercent}% correction)`);
    },
    
    resetCalibration() {
        this.driftCalibration = 1.0;
        localStorage.removeItem('film-spotter-calibration-' + this.sessionId);
        this.syncCalibrationToFirebase();
        this.updateTimecode();
        this.recalculateEventTimecodes();
        this.updateCalibrationStatus();
        this.showMessage('✓ Calibration reset');
    },
    
    updateCalibrationStatus() {
        const status = document.getElementById('calibrationStatus');
        const resetBtn = document.getElementById('resetCalibrationBtn');
        if (!status) return;
        
        if (this.driftCalibration !== 1.0) {
            const driftPercent = ((this.driftCalibration - 1) * 100).toFixed(4);
            status.textContent = `Calibrated: ${driftPercent}% correction`;
            status.style.color = '#4a9eff';
            if (resetBtn) resetBtn.style.display = 'inline-block';
        } else {
            status.textContent = 'Not calibrated';
            status.style.color = '#808080';
            if (resetBtn) resetBtn.style.display = 'none';
        }
    },
    
    async syncCalibrationToFirebase() {
        if (this.db && this.sessionId) {
            try {
                await this.db.collection('sessions').doc(this.sessionId).set({
                    driftCalibration: this.driftCalibration
                }, { merge: true });
                console.log(`🔄 Synced calibration to Firebase: ${this.driftCalibration}`);
            } catch (error) {
                console.error('❌ Error syncing calibration:', error);
            }
        }
    },
    
    toggleFollowEvents() {
        this.followEvents = document.getElementById('followEvents').checked;
        if (this.followEvents) {
            this.showMessage('📍 Following events - will auto-scroll');
            
            // Immediately scroll to the current event (fixes: engaging Follow
            // Events mid-playback did nothing until the NEXT event change)
            const currentTime = this.video ? this.video.currentTime : 0;
            const sortedEvents = [...this.storage.hitPoints].sort((a, b) => a.time - b.time);
            let currentEvent = null;
            for (let i = sortedEvents.length - 1; i >= 0; i--) {
                if (currentTime >= sortedEvents[i].time - 0.2) {
                    currentEvent = sortedEvents[i];
                    break;
                }
            }
            
            if (currentEvent) {
                const currentElement = document.querySelector(`.hit-point[data-id="${currentEvent.id}"]`);
                const container = document.getElementById('hitpointsTab');
                if (currentElement && container) {
                    const headerOffset = 150;
                    const scrollPosition = currentElement.offsetTop - (container.clientHeight / 2) + (currentElement.clientHeight / 2) - headerOffset;
                    container.scrollTo({ top: Math.max(0, scrollPosition), behavior: 'smooth' });
                }
            }
        } else {
            this.showMessage('Follow events disabled');
        }
    },
    
    highlightCurrentEvent() {
        // Throttle updates to every 100ms to prevent flashing
        const now = Date.now();
        if (now - this.lastHighlightUpdate < 100) {
            return;
        }
        this.lastHighlightUpdate = now;
        
        const currentTime = this.video.currentTime;
        
        // Find the current event (the most recent one we've passed)
        let currentEvent = null;
        let nextEvent = null;
        
        // Sort events by time
        const sortedEvents = [...this.storage.hitPoints].sort((a, b) => a.time - b.time);
        
        // Find the LAST event we've passed (or are very close to)
        for (let i = sortedEvents.length - 1; i >= 0; i--) {
            // We've passed this event (with 0.2s tolerance for timing jitter)
            if (currentTime >= sortedEvents[i].time - 0.2) {
                currentEvent = sortedEvents[i];
                nextEvent = sortedEvents[i + 1] || null;
                break;
            }
        }
        
        // Only update if the highlighted event has changed
        const newHighlightId = currentEvent ? currentEvent.id : null;
        const highlightChanged = this.currentHighlightedEventId !== newHighlightId;
        
        if (highlightChanged) {
            console.log(`💡 Highlight changed: ${this.currentHighlightedEventId} → ${newHighlightId}`);
        }
        
        // Update highlights
        const eventElements = document.querySelectorAll('.hit-point');
        eventElements.forEach(el => {
            const timecodeSpan = el.querySelector('.timecode-editable');
            if (!timecodeSpan) return;
            
            // Match by unique marker ID (NOT timecode text - multiple markers
            // can share a timecode in multi-user sessions, which caused several
            // markers to highlight at once and Follow Events to jump around)
            const isCurrentEvent = currentEvent && el.dataset.id === String(currentEvent.id);
            const currentBg = el.style.backgroundColor;
            
            if (isCurrentEvent) {
                // This is the current event
                if (highlightChanged) {
                    // JUST became current - fade in
                    el.style.transition = 'background-color 0.8s ease-in';
                    el.style.backgroundColor = 'rgba(0, 102, 204, 0.15)';
                    console.log(`✨ Fading IN: ${timecodeSpan.textContent} (was: ${currentBg})`);
                } else {
                    // Already current - keep it lit (no transition to avoid flashing)
                    el.style.transition = 'none';
                    el.style.backgroundColor = 'rgba(0, 102, 204, 0.15)';
                    // Only log if background was somehow wrong
                    if (!currentBg || !currentBg.includes('102, 204')) {
                        console.log(`🔧 Maintaining highlight: ${timecodeSpan.textContent} (was: ${currentBg})`);
                    }
                }
            } else {
                // Not current - clear ANY non-default background (fixes stuck highlights)
                if (currentBg && currentBg !== '' && currentBg !== 'rgb(26, 26, 26)' && currentBg !== '#1a1a1a') {
                    // Was highlighted (by playback or accident), fade to default background
                    el.style.transition = 'background-color 1.5s ease-out';
                    el.style.backgroundColor = '#1a1a1a'; // Dark background to match
                    if (highlightChanged) {
                        console.log(`💨 Fading OUT: ${timecodeSpan.textContent} to black`);
                    }
                }
            }
        });
        
        // Update tracked highlighted event
        this.currentHighlightedEventId = newHighlightId;
        
        // Auto-scroll to current event if Follow Events is enabled
        if (this.followEvents && highlightChanged && currentEvent) {
            console.log(`📍 Follow Events: Looking for ${currentEvent.timecode}`);
            const currentElement = Array.from(eventElements).find(el => 
                el.dataset.id === String(currentEvent.id)
            );
            
            if (currentElement) {
                // Get the ACTUAL scrollable container (tab-content parent, not hitPointsList)
                const container = document.getElementById('hitpointsTab');
                if (container) {
                    // Calculate position to scroll to (center the element)
                    const elementTop = currentElement.offsetTop;
                    const containerHeight = container.clientHeight;
                    const elementHeight = currentElement.clientHeight;
                    
                    // Add offset to account for filters/follow events header (~150px)
                    const headerOffset = 150;
                    const scrollPosition = elementTop - (containerHeight / 2) + (elementHeight / 2) - headerOffset;
                    
                    console.log(`📍 Scrolling to ${currentEvent.timecode}: offset=${elementTop}, scrollTo=${scrollPosition}`);
                    
                    container.scrollTo({
                        top: scrollPosition,
                        behavior: 'smooth'
                    });
                } else {
                    console.log(`⚠️ Container 'hitpointsTab' not found`);
                }
            } else {
                console.log(`⚠️ Element not found for ${currentEvent.timecode}`);
            }
        } else {
            if (highlightChanged && currentEvent) {
                console.log(`📍 Follow Events disabled (followEvents=${this.followEvents})`);
            }
        }
    },
    
    updateTimelineMarkers() {
        const duration = this.video.duration;
        if (!duration) return;
        
        const markersContainer = document.getElementById('timelineMarkers');
        if (!markersContainer) return;
        
        markersContainer.innerHTML = '';
        
        // Filter markers by active filters
        let filteredPoints = this.storage.hitPoints;
        if (!this.activeFilters.includes('global')) {
            filteredPoints = this.storage.hitPoints.filter(hp => 
                (hp.department === 'global' || this.activeFilters.includes(hp.department || 'music'))
            );
        }
        
        filteredPoints.forEach(hp => {
            const marker = document.createElement('div');
            marker.className = 'timeline-marker';
            const position = (hp.time / duration) * 100;
            
            // Get color from stored marker or department config
            const color = hp.color || '#ffcc00';
            
            // Set position and styling
            marker.style.left = position + '%';
            marker.style.background = color;
            marker.setAttribute('style', marker.getAttribute('style') + '; width: 3px !important; min-width: 3px !important; max-width: 3px !important;');
            
            // Get label from department config
            const dept = hp.department || 'music';
            const deptConfig = this.departments[dept];
            const markerConfig = deptConfig.markers.find(m => m.value === hp.type);
            const label = markerConfig ? markerConfig.label : hp.type;
            
            marker.title = `${label}: ${hp.timecode} - ${hp.note}`;
            marker.onclick = () => this.jumpToHitPoint(hp.time);
            markersContainer.appendChild(marker);
        });
    },
    
    showMessage(text, isError = false) {
        const messageDiv = document.createElement('div');
        messageDiv.className = isError ? 'error-message' : 'success-message';
        messageDiv.textContent = text;
        document.body.appendChild(messageDiv);
        
        setTimeout(() => {
            messageDiv.remove();
        }, 3000);
    },
    
    async markHitPoint() {
        // Check permission
        if (!this.canMark) {
            this.showMessage('⛔ You do not have permission to mark events', true);
            return;
        }
        
        const limited = limitNote(document.getElementById('hitPointNote').value.trim());
        const note = limited.text;
        if (limited.truncated) this.showMessage('Note trimmed to ' + MAX_NOTE_WORDS + ' words', true);
        const time = this.video.currentTime;
        const markerType = document.getElementById('markerType').value;
        const deptSelect = document.getElementById('departmentSelect').value;
        
        // Determine actual department (if Global, determine from marker type)
        let department = this.currentDepartment;
        if (deptSelect === 'global') {
            // Find which department this marker belongs to
            for (let deptKey in this.departments) {
                if (this.departments[deptKey].markers.find(m => m.value === markerType)) {
                    department = deptKey;
                    break;
                }
            }
        }
        
        if (!time && time !== 0) {
            this.showMessage('Please load a video first', true);
            return;
        }
        
        // Get marker color from department config
        const deptConfig = this.departments[department];
        const markerConfig = deptConfig.markers.find(m => m.value === markerType);
        const markerColor = markerConfig ? markerConfig.color : deptConfig.color;
        
        const hitPoint = {
            id: `${slugId(this.userName)}-${Date.now()}`, // Unique ID with username
            time: time,
            timecode: document.getElementById('timecode').textContent,
            note: note || 'Unmarked marker',
            timestamp: new Date().toISOString(),
            user: this.userName,
            type: markerType,
            department: department,
            color: markerColor,
            manuallyEditedTimecode: false // Track if user manually edited timecode
        };
        
        // Add music metadata if applicable
        if (department === 'music') {
            const categoryChecked = document.querySelector('input[name="category"]:checked');
            const usageChecked = document.querySelector('input[name="usage"]:checked');
            hitPoint.category = categoryChecked ? categoryChecked.value : null;
            hitPoint.usage = usageChecked ? usageChecked.value : null;
        }
        
        console.log('Marking hit point:', hitPoint);
        
        this.storage.hitPoints.push(hitPoint);
        this.storage.hitPoints.sort((a, b) => a.time - b.time);
        
        // Save to Firebase IMMEDIATELY as individual document
        try {
            await this.saveMarkerToFirebase(hitPoint);
        } catch (error) {
            // Error already shown by saveMarkerToFirebase
            console.error('Failed to save to Firebase, but saved locally');
        }
        
        // Also save to localStorage as backup
        localStorage.setItem('film-spotter-hitpoints-' + this.sessionId, JSON.stringify(this.storage.hitPoints));
        
        const markerLabel = markerConfig ? markerConfig.label : markerType;
        this.showMessage(`✓ ${markerLabel} marked at ` + hitPoint.timecode);
        
        // Clear inputs
        document.getElementById('hitPointNote').value = '';
        if (department === 'music') {
            document.querySelectorAll('input[name="category"]').forEach(cb => cb.checked = false);
            document.querySelectorAll('input[name="usage"]').forEach(cb => cb.checked = false);
        }
        
        // Auto-iterate cues: alternate Music In/Out and pre-fill next cue name
        this.advanceAutoCue(department, markerType, note);
        
        await this.refreshHitPoints();
    },
    
    advanceAutoCue(department, markedType, markedNote) {
        if (!this.autoIterateCues) return;
        if (department !== 'music') return;
        if (markedType !== 'music-in' && markedType !== 'music-out') return;
        
        // Adopt the user's actual naming as ground truth: if the note they
        // marked matches "<prefix><number>_In/Out" (e.g. "2m14_In"), sync our
        // counter to it - handles reel changes and manual renumbering.
        const m = (markedNote || '').match(/^(.*?)(\d+)_(in|out)$/i);
        if (m) {
            this.cuePrefix = m[1];
            this.nextCueNumber = parseInt(m[2], 10);
            // If they marked an In, next is that cue's Out; if an Out, next cue's In
            if (m[3].toLowerCase() === 'in') {
                this.nextCueIsIn = false;
            } else {
                this.nextCueIsIn = true;
                this.nextCueNumber += 1;
            }
        } else {
            // Note didn't follow the pattern - still alternate based on marker type
            if (markedType === 'music-in') {
                this.nextCueIsIn = false;
            } else {
                this.nextCueIsIn = true;
                this.nextCueNumber += 1;
            }
        }
        
        this.applyAutoCue();
    },
    
    applyAutoCue() {
        // Set the marker type dropdown and pre-fill the note with the next cue
        const markerSelect = document.getElementById('markerType');
        const noteInput = document.getElementById('hitPointNote');
        const nextType = this.nextCueIsIn ? 'music-in' : 'music-out';
        const cueName = `${this.cuePrefix}${String(this.nextCueNumber).padStart(2, '0')}_${this.nextCueIsIn ? 'In' : 'Out'}`;
        
        // Only set the dropdown if that option exists in the current department
        if (markerSelect && Array.from(markerSelect.options).some(o => o.value === nextType)) {
            markerSelect.value = nextType;
        }
        if (noteInput && !noteInput.value.trim()) {
            noteInput.value = cueName;
        }
        
        const status = document.getElementById('autoIterateStatus');
        if (status) status.textContent = `Next: ${cueName}`;
    },
    
    toggleAutoIterate() {
        this.autoIterateCues = document.getElementById('autoIterateCues').checked;
        const status = document.getElementById('autoIterateStatus');
        if (this.autoIterateCues) {
            this.applyAutoCue();
            this.showMessage('✓ Auto-iterate cues enabled');
        } else {
            if (status) status.textContent = 'Off';
            this.showMessage('Auto-iterate cues disabled');
        }
    },
    
    async refreshHitPoints() {
        const listElement = document.getElementById('hitPointsList');
        const emptyElement = document.getElementById('emptyHitPoints');
        
        // Filter hit points by active filters
        let filteredPoints = this.storage.hitPoints;
        if (!this.activeFilters.includes('global')) {
            filteredPoints = this.storage.hitPoints.filter(hp => 
                (hp.department === 'global' || this.activeFilters.includes(hp.department || 'music'))
            );
        }
        
        if (filteredPoints.length === 0) {
            listElement.innerHTML = '';
            emptyElement.classList.remove('hidden');
        } else {
            emptyElement.classList.add('hidden');
            listElement.innerHTML = filteredPoints.map(hp => {
                // Get label and color from department config
                const dept = hp.department || 'music';
                const deptConfig = this.departments[dept];
                const markerConfig = deptConfig.markers.find(m => m.value === hp.type);
                const label = markerConfig ? markerConfig.label : hp.type;
                const color = hp.color || (markerConfig ? markerConfig.color : deptConfig.color);
                
                // Short label for display
                let shortLabel = label;
                if (label === 'Music In') shortLabel = 'M-IN';
                else if (label === 'Music Out') shortLabel = 'M-OUT';
                else if (label === 'Song In') shortLabel = 'S-IN';
                else if (label === 'Song Out') shortLabel = 'S-OUT';
                else if (label === 'Audio Reference') shortLabel = 'AREF';
                else if (label === 'Hit Point') shortLabel = '•';
                else if (label === 'Backgrounds') shortLabel = 'BG';
                else if (label === 'Clean Up') shortLabel = 'CLNP';
                
                // Category/Usage abbreviations for music department
                let metadataTag = '';
                if (dept === 'music' && (hp.category || hp.usage)) {
                    const catAbbr = hp.category === 'source' ? 'S' : hp.category === 'underscore' ? 'U' : '';
                    const useAbbr = hp.usage === 'bg-inst' ? 'BI' : 
                                   hp.usage === 'bg-vocal' ? 'BV' : 
                                   hp.usage === 'vis-inst' ? 'VI' : 
                                   hp.usage === 'vis-vocal' ? 'VV' : 
                                   hp.usage === 'title-credits' ? 'TC' : 
                                   hp.usage === 'end-credits' ? 'EC' : '';
                    
                    const parts = [];
                    if (catAbbr) parts.push(catAbbr);
                    if (useAbbr) parts.push(useAbbr);
                    
                    if (parts.length > 0) {
                        metadataTag = ` <span style="font-size: 10px; color: #808080;">- ${parts.join('/')}</span>`;
                    }
                }
                
                const c = safeColor(color, '#4c9be8');
                return `
                    <div class="hit-point" data-id="${esc(hp.id)}" style="border-left-color: ${c};">
                        <div class="hit-point-header">
                            <span class="hit-point-time" style="color: ${c};">
                                <span class="marker-label" style="background: ${c}33;">${esc(shortLabel)}</span>
                                <span class="timecode-editable">${esc(hp.timecode)}</span>${metadataTag}
                            </span>
                            <div class="hit-point-actions">
                                <button class="icon-btn" onclick="app.jumpToHitPoint(${Number(hp.time) || 0})" title="Jump">↩</button>
                                <button class="icon-btn" onclick="app.openEditModal(${jsArg(hp.id)})" title="Edit">✎</button>
                                <button class="icon-btn" onclick="app.deleteHitPoint(${jsArg(hp.id)})" title="Delete">×</button>
                            </div>
                        </div>
                        <div class="hit-point-note" data-note-id="${esc(hp.id)}">${esc(hp.note)}</div>
                        <div class="hit-point-user">— ${esc(hp.user || 'Unknown')} • ${esc(deptConfig.name)}</div>
                    </div>
                `;
            }).join('');
        }
        
        this.setupNoteCollapse();

        this.updateTimelineMarkers();
        
        // Update custom timeline markers
        if (this.updateCustomTimelineMarkers) {
            this.updateCustomTimelineMarkers();
        }
    },

    // ---- Long notes: show 3 lines, click to expand / collapse ----
    expandedNotes: new Set(),

    setupNoteCollapse() {
        const list = document.getElementById('hitPointsList');
        if (!list) return;
        const notes = [...list.querySelectorAll('.hit-point-note')];
        // Pass 1: measure every note at full height. (A clamped box does not report its
        // hidden height in all browsers, so compare full height to three line-heights.)
        notes.forEach(el => el.classList.remove('clamped'));
        const longIds = new Set();
        notes.forEach(el => {
            const cs = getComputedStyle(el);
            let lh = parseFloat(cs.lineHeight);
            if (!lh) lh = (parseFloat(cs.fontSize) || 13) * 1.4;
            if (el.getBoundingClientRect().height > lh * 3 + 2) longIds.add(el.dataset.noteId);
        });
        // Pass 2: apply collapse + toggle buttons
        notes.forEach(el => {
            const id = el.dataset.noteId;
            const isLong = longIds.has(id);
            el.classList.toggle('is-long', isLong);
            if (!isLong) return;
            const open = this.expandedNotes.has(id);
            el.classList.toggle('clamped', !open);
            const btn = document.createElement('button');
            btn.type = 'button';
            btn.className = 'note-toggle';
            btn.dataset.noteId = id;
            btn.setAttribute('aria-expanded', open ? 'true' : 'false');
            btn.textContent = open ? 'Show less' : 'Show more';
            el.after(btn);
        });
        if (!list.dataset.noteClicks) {
            list.dataset.noteClicks = '1';
            list.addEventListener('click', (e) => {
                const target = e.target.closest('.note-toggle, .hit-point-note.is-long');
                if (!target) return;
                if (window.getSelection && String(window.getSelection()).length > 0) return; // user is selecting text
                this.toggleNote(target.dataset.noteId);
            });
        }
    },

    toggleNote(id) {
        if (this.expandedNotes.has(id)) this.expandedNotes.delete(id); else this.expandedNotes.add(id);
        const list = document.getElementById('hitPointsList');
        if (!list) return;
        const open = this.expandedNotes.has(id);
        list.querySelectorAll('[data-note-id]').forEach(el => {
            if (el.dataset.noteId !== id) return;
            if (el.classList.contains('hit-point-note')) el.classList.toggle('clamped', !open);
            if (el.classList.contains('note-toggle')) {
                el.textContent = open ? 'Show less' : 'Show more';
                el.setAttribute('aria-expanded', open ? 'true' : 'false');
            }
        });
    },
    
    jumpToHitPoint(time) {
        this.video.currentTime = time;
        this.syncPlaybackState(); // Sync jump to other browsers
    },
    
    async deleteHitPoint(id) {
        // Find the marker to show in confirmation
        const marker = this.storage.hitPoints.find(hp => hp.id === id);
        const markerInfo = marker ? `"${marker.note || marker.timecode}"` : 'this marker';
        
        // Confirmation dialog
        if (!confirm(`Are you sure you want to delete ${markerInfo}?`)) {
            return; // User cancelled
        }
        
        this.storage.hitPoints = this.storage.hitPoints.filter(hp => hp.id !== id);
        
        // Delete from Firebase
        if (this.db && this.sessionId) {
            try {
                await this.db.collection('sessions').doc(this.sessionId)
                    .collection('markers').doc(id).delete();
                console.log(`🗑️ Deleted marker ${id} from Firebase`);
            } catch (error) {
                console.error('❌ Error deleting marker from Firebase:', error);
            }
        }
        
        // Save to localStorage
        localStorage.setItem('film-spotter-hitpoints-' + this.sessionId, JSON.stringify(this.storage.hitPoints));
        
        await this.refreshHitPoints();
        this.showMessage('✓ Marker deleted');
    },
    
    openEditModal(id) {
        const hitPoint = this.storage.hitPoints.find(hp => hp.id === id);
        if (!hitPoint) return;
        
        this.editingEventId = id;
        
        // Populate modal fields
        document.getElementById('editTimecode').value = hitPoint.timecode;
        document.getElementById('editNote').value = hitPoint.note;
        
        // Show/hide music metadata based on department
        const musicMetadata = document.getElementById('editMusicMetadata');
        if (hitPoint.department === 'music') {
            musicMetadata.classList.remove('hidden');
            
            // Set category checkboxes
            document.querySelectorAll('input[name="edit-category"]').forEach(cb => {
                cb.checked = (cb.value === hitPoint.category);
            });
            
            // Set usage checkboxes
            document.querySelectorAll('input[name="edit-usage"]').forEach(cb => {
                cb.checked = (cb.value === hitPoint.usage);
            });
        } else {
            musicMetadata.classList.add('hidden');
        }
        
        // Show modal
        document.getElementById('editModal').classList.remove('hidden');
    },
    
    closeEditModal() {
        document.getElementById('editModal').classList.add('hidden');
        this.editingEventId = null;
    },
    
    async saveEditedEvent() {
        console.log('💾 saveEditedEvent called');
        console.log('   editingEventId:', this.editingEventId);
        
        if (!this.editingEventId) {
            console.error('❌ No event being edited');
            alert('Error: No event selected for editing');
            return;
        }
        
        const hitPoint = this.storage.hitPoints.find(hp => hp.id === this.editingEventId);
        if (!hitPoint) {
            console.error('❌ Event not found:', this.editingEventId);
            alert('Error: Event not found');
            return;
        }
        
        console.log('✓ Found event to edit:', hitPoint);
        
        const newTimecode = document.getElementById('editTimecode').value.trim();
        const limitedEdit = limitNote(document.getElementById('editNote').value.trim());
        const newNote = limitedEdit.text;
        if (limitedEdit.truncated) this.showMessage('Note trimmed to ' + MAX_NOTE_WORDS + ' words', true);
        
        // Validate timecode format
        const parts = newTimecode.split(/[:;]/);
        if (parts.length !== 4) {
            alert('Invalid timecode format. Use HH:MM:SS:FF');
            return;
        }
        
        // Update event
        const originalTimecode = hitPoint.timecode;
        hitPoint.timecode = newTimecode;
        hitPoint.note = newNote || 'Unmarked marker';
        
        // Mark as manually edited if timecode changed
        if (originalTimecode !== newTimecode) {
            hitPoint.manuallyEditedTimecode = true;
        }
        
        // Update music metadata if applicable
        if (hitPoint.department === 'music') {
            const categoryChecked = document.querySelector('input[name="edit-category"]:checked');
            const usageChecked = document.querySelector('input[name="edit-usage"]:checked');
            hitPoint.category = categoryChecked ? categoryChecked.value : null;
            hitPoint.usage = usageChecked ? usageChecked.value : null;
        }
        
        // Save to Firebase
        await this.saveMarkerToFirebase(hitPoint);
        
        // Save to localStorage
        localStorage.setItem('film-spotter-hitpoints-' + this.sessionId, JSON.stringify(this.storage.hitPoints));
        
        this.showMessage('✓ Event updated');
        this.closeEditModal();
        await this.refreshHitPoints();
    },
    
    togglePasswordField() {
        const checkbox = document.getElementById('enablePassword');
        const row = document.getElementById('sessionPasswordRow');
        if (row) row.classList.toggle('hidden', !checkbox.checked);
    },
    
    toggleShowPassword() {
        const f = document.getElementById('sessionPassword'), b = document.getElementById('sessionPasswordShow');
        const show = f.type === 'password';
        f.type = show ? 'text' : 'password';
        b.textContent = show ? 'Hide' : 'Show';
    },
    
    toggleParticipantsPanel() {
        const panel = document.getElementById('participantsPanel');
        
        const hs = document.getElementById('hostSettings');
        if (hs) hs.classList.toggle('hidden', !this.isHost);
        this.updateDecoupleUI();
        if (panel.classList.contains('hidden')) {
            // Render the live Firestore participant list (the old activeUsers list is legacy and empty)
            if (this.latestParticipants) {
                this.updateParticipantsPanel(this.latestParticipants);
            } else {
                this.updateParticipantsList();
            }
            panel.classList.remove('hidden');
        } else {
            panel.classList.add('hidden');
        }
    },
    
    updateParticipantsList() {
        const listElement = document.getElementById('participantsList');
        const users = this.activeUsers || [];
        
        if (users.length === 0) {
            listElement.innerHTML = '<p style="color: #808080; text-align: center;">No participants</p>';
            return;
        }
        
        listElement.innerHTML = users.map(user => {
            const isCurrentUser = user.user === this.userName;
            const role = user.role || 'viewer';
            const roleLabel = role === 'host' ? '⭐ Host' : role === 'co-host' ? '👑 Co-Host' : '👤 Viewer';
            
            let actions = '';
            
            // Only host can manage others
            if (this.userRole === 'host' && !isCurrentUser) {
                if (role === 'co-host') {
                    actions = `
                        <button class="btn btn-secondary" style="padding: 4px 8px; font-size: 11px;" onclick="app.revokeCoHost(${jsArg(user.user)})">Revoke Control</button>
                        <button class="btn btn-danger" style="padding: 4px 8px; font-size: 11px;" onclick="app.kickUser(${jsArg(user.user)})">Kick</button>
                    `;
                } else {
                    actions = `
                        <button class="btn" style="padding: 4px 8px; font-size: 11px;" onclick="app.giveCoHost(${jsArg(user.user)})">Give Control</button>
                        <button class="btn btn-danger" style="padding: 4px 8px; font-size: 11px;" onclick="app.kickUser(${jsArg(user.user)})">Kick</button>
                    `;
                }
            }
            
            return `
                <div style="background: #1a1a1a; padding: 12px; border-radius: 4px; margin-bottom: 8px;">
                    <div style="display: flex; justify-content: space-between; align-items: center;">
                        <div>
                            <div style="font-weight: bold; color: ${isCurrentUser ? '#0066cc' : '#e0e0e0'};">
                                ${esc(user.user)}${isCurrentUser ? ' (You)' : ''}
                            </div>
                            <div style="font-size: 11px; color: #808080;">${roleLabel}</div>
                        </div>
                        <div style="display: flex; gap: 6px;">
                            ${actions}
                        </div>
                    </div>
                </div>
            `;
        }).join('');
    },
    
    giveCoHost(username) {
        const user = this.activeUsers.find(u => u.user === username);
        if (user) {
            user.role = 'co-host';
            this.saveActiveUsers();
            this.updateParticipantsList();
            this.showMessage(`✓ Gave control to ${username}`);
        }
    },
    
    revokeCoHost(username) {
        const user = this.activeUsers.find(u => u.user === username);
        if (user) {
            user.role = 'viewer';
            this.saveActiveUsers();
            this.updateParticipantsList();
            this.showMessage(`✓ Revoked control from ${username}`);
        }
    },
    
    kickUser(username) {
        if (confirm(`Kick ${username} from the session?`)) {
            this.activeUsers = this.activeUsers.filter(u => u.user !== username);
            this.saveActiveUsers();
            this.updateParticipantsList();
            this.showMessage(`✓ Kicked ${username}`);
        }
    },
    
    saveActiveUsers() {
        localStorage.setItem('film-spotter-users-' + this.sessionId, JSON.stringify(this.activeUsers));
    },
    
    
    jumpToFrame(timecode) {
        if (!timecode) {
            timecode = prompt('Enter timecode (HH:MM:SS:FF or HHMMSSFF):', '00:00:00:00');
        }
        if (!timecode) return;
        
        timecode = timecode.trim();
        let hours, minutes, seconds, frames;
        
        // Check if it's 8 digits with no separators (HHMMSSFF)
        if (/^\d{8}$/.test(timecode)) {
            hours = parseInt(timecode.substring(0, 2)) || 0;
            minutes = parseInt(timecode.substring(2, 4)) || 0;
            seconds = parseInt(timecode.substring(4, 6)) || 0;
            frames = parseInt(timecode.substring(6, 8)) || 0;
        } else {
            // Parse timecode format HH:MM:SS:FF or HH:MM:SS;FF
            const parts = timecode.split(/[:;]/);
            if (parts.length !== 4) {
                alert('Invalid timecode format. Use HH:MM:SS:FF or HHMMSSFF (8 digits)');
                this.updateTimecode();
                return;
            }
            
            hours = parseInt(parts[0]) || 0;
            minutes = parseInt(parts[1]) || 0;
            seconds = parseInt(parts[2]) || 0;
            frames = parseInt(parts[3]) || 0;
        }
        
        // Calculate time in seconds (this includes the offset calculation)
        const targetTime = hours * 3600 + minutes * 60 + seconds + (frames / this.fps);
        
        // Subtract the offset to get the actual video time
        const videoTime = (targetTime - this.timecodeOffset) / this.driftCalibration;
        
        if (videoTime < 0 || videoTime > this.video.duration) {
            alert('Timecode is outside video duration');
            this.updateTimecode();
            return;
        }
        
        this.video.currentTime = videoTime;
        
        // Format display timecode
        const displayTC = `${String(hours).padStart(2, '0')}:${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}:${String(frames).padStart(2, '0')}`;
        this.showMessage('✓ Jumped to ' + displayTC);
    },
    
    async sendChat() {
        // Check permission
        if (!this.canChat) {
            this.showMessage('⛔ You do not have permission to send messages', true);
            return;
        }
        
        const input = document.getElementById('chatInput');
        const message = input.value.trim();
        
        if (!message) {
            return;
        }
        
        const chatMessage = {
            id: `${slugId(this.userName)}-${Date.now()}`, // Unique ID with username prefix
            text: message,
            timestamp: new Date().toISOString(), // Use ISO for better sorting
            user: this.userName
        };
        
        console.log('Sending chat message:', chatMessage);
        
        this.storage.chatMessages.push(chatMessage);
        
        // Save to Firebase IMMEDIATELY as individual document
        try {
            await this.saveChatToFirebase(chatMessage);
        } catch (error) {
            // Error already shown by saveChatToFirebase
            console.error('Failed to save chat to Firebase, but saved locally');
        }
        
        // Also save to localStorage as backup
        localStorage.setItem('film-spotter-chat-' + this.sessionId, JSON.stringify(this.storage.chatMessages));
        
        input.value = '';
        await this.refreshChat();
    },
    
    handleChatEnter(event) {
        if (event.key === 'Enter') {
            event.preventDefault(); // Prevent form submission
            this.sendChat().catch(error => {
                console.error('❌ Error in sendChat:', error);
                alert(`Failed to send message: ${error.message}`);
            });
        }
    },
    
    getUserColor(username) {
        // Assign colors based on participant order to prevent collisions
        // Store color assignments in memory
        if (!this.userColorMap) {
            this.userColorMap = {};
            this.nextColorIndex = 0;
        }
        
        // If user already has a color, return it
        if (this.userColorMap[username]) {
            return this.userColorMap[username];
        }
        
        // Assign next color in sequence
        const colors = [
            'hsl(210, 70%, 60%)', // Blue
            'hsl(30, 70%, 60%)',  // Orange
            'hsl(120, 70%, 60%)', // Green
            'hsl(330, 70%, 60%)', // Pink
            'hsl(270, 70%, 60%)', // Purple
            'hsl(180, 70%, 60%)', // Cyan
            'hsl(60, 70%, 60%)',  // Yellow
            'hsl(300, 70%, 60%)', // Magenta
            'hsl(15, 70%, 60%)',  // Red-orange
            'hsl(240, 70%, 60%)', // Blue-purple
            'hsl(150, 70%, 60%)', // Green-cyan
            'hsl(345, 70%, 60%)', // Red-pink
        ];
        
        const color = colors[this.nextColorIndex % colors.length];
        this.userColorMap[username] = color;
        this.nextColorIndex++;
        
        console.log(`🎨 Assigned ${username} → ${color}`);
        
        return color;
    },
    
    async refreshChat() {
        const chatElement = document.getElementById('chatMessages');
        // Only redraw when something changed. (Redrawing every 2 seconds threw the
        // scroll position to the bottom and cleared any text being selected.)
        const msgs = this.storage.chatMessages;
        const sig = msgs.length + ':' + (msgs.length ? msgs[msgs.length - 1].id : '');
        if (sig === this._chatSig) return;
        const wasAtBottom = chatElement.scrollTop + chatElement.clientHeight >= chatElement.scrollHeight - 40;
        this._chatSig = sig;
        chatElement.innerHTML = msgs.map(msg => {
            const userColor = safeColor(this.getUserColor(msg.user || 'Anonymous'), '#4c9be8');
            return `
                <div class="chat-message">
                    <div class="chat-header">
                        <span class="chat-user" style="color: ${userColor}; font-weight: bold;">${esc(msg.user || 'Anonymous')}</span>
                        <span class="chat-timestamp">${esc(msg.timestamp)}</span>
                    </div>
                    <div class="chat-text">${esc(msg.text)}</div>
                </div>
            `;
        }).join('');
        
        if (wasAtBottom || sig !== this._chatSigPrev) chatElement.scrollTop = chatElement.scrollHeight;
        this._chatSigPrev = sig;
    },
    
    switchTab(tabName) {
        document.querySelectorAll('.tab').forEach(tab => {
            tab.classList.remove('active');
        });
        event.target.classList.add('active');
        
        document.getElementById('hitpointsTab').classList.add('hidden');
        document.getElementById('chatTab').classList.add('hidden');
        
        if (tabName === 'hitpoints') {
            document.getElementById('hitpointsTab').classList.remove('hidden');
        } else if (tabName === 'chat') {
            document.getElementById('chatTab').classList.remove('hidden');
        }
    },
    
    async exportData() {
        // Show export format selection modal
        document.getElementById('exportModal').classList.remove('hidden');
    },
    
    closeExportModal() {
        document.getElementById('exportModal').classList.add('hidden');
    },
    
    showUpgradeModal() {
        document.getElementById('exportModal').classList.add('hidden');
        document.getElementById('upgradeModal').classList.remove('hidden');
    },
    
    closeUpgradeModal() {
        document.getElementById('upgradeModal').classList.add('hidden');
    },
    
    joinWaitlist() {
        // For now, just show a message
        // Later this will integrate with email capture
        alert('Thank you for your interest! We\'ll notify you when paid plans launch.\n\nFor now, reach out to support@filmspotter.app to get early access.');
        this.closeUpgradeModal();
    },
    
    createNewSession() {
        if (confirm('Start a new session? This will clear current session data and generate a new session ID.')) {
            if (this.voice) { try { this.voice.leave(true); } catch (e) {} }
            // Clear old listeners FIRST
            if (this.unsubscribeListeners) {
                this.unsubscribeListeners.forEach(unsub => unsub());
                this.unsubscribeListeners = [];
            }
            
            // Clear heartbeat
            if (this.participantHeartbeat) {
                clearInterval(this.participantHeartbeat);
            }
            
            // Generate new random session ID
            const newSessionId = 'session-' + Math.random().toString(36).substr(2, 9);
            this.sessionId = newSessionId;
            localStorage.setItem('film-spotter-session-id', newSessionId);
            
            // Clear form fields
            document.getElementById('userNameInput').value = this.userName;
            document.getElementById('sessionNameInput').value = '';
            document.getElementById('videoUrlInput').value = '';
            document.getElementById('projectNameInput').value = '';
            document.getElementById('sessionPassword').value = '';
            document.getElementById('enablePassword').checked = false;
            document.getElementById('sessionPasswordRow').classList.add('hidden');
            document.getElementById('timecodeOffset').value = '';
            
            // Reset timecode offset
            this.timecodeOffset = 0;
            
            // Update preview
            document.getElementById('sessionIdDisplay').textContent = newSessionId;
            document.getElementById('copyLinkBtn').style.display = 'none';
            
            // Clear local storage for this session
            localStorage.removeItem('film-spotter-hitpoints-' + newSessionId);
            localStorage.removeItem('film-spotter-chat-' + newSessionId);
            
            // Clear in-memory data
            this.storage.hitPoints = [];
            this.storage.chatMessages = [];
            
            // Re-setup Firebase listeners for NEW session
            if (this.db) {
                this.setupFirebaseListeners();
                console.log(`✅ Firebase reconnected to new session: ${newSessionId}`);
            }
            
            this.showMessage('✓ New session created: ' + newSessionId);
            console.log('🆕 Created new session:', newSessionId);
        }
    },
    
    async confirmExport() {
        const exportCSV = document.getElementById('exportCSV').checked;
        const exportJSON = document.getElementById('exportJSON').checked;
        const exportEDL = document.getElementById('exportEDL').checked;
        const exportMIDI = document.getElementById('exportMIDI').checked;
        
        if (!exportCSV && !exportJSON && !exportEDL && !exportMIDI) {
            alert('Please select at least one export format');
            return;
        }
        
        this.closeExportModal();
        
        const exportFiltered = document.getElementById('exportFiltered').checked;
        
        // Determine which events to export
        let eventsToExport = this.storage.hitPoints;
        
        if (exportFiltered && !this.activeFilters.includes('global')) {
            eventsToExport = this.storage.hitPoints.filter(hp => 
                (hp.department === 'global' || this.activeFilters.includes(hp.department || 'music'))
            );
        }
        
        if (eventsToExport.length === 0) {
            alert('No events to export');
            return;
        }
        
        // Get project name for filename
        const projectName = document.getElementById('projectNameInput').value.trim() || 'Untitled';
        const safeProjectName = projectName.replace(/[^a-z0-9]/gi, '_');
        
        // Create CSV export
        const csvContent = [
            ['Department', 'Type', 'Marker Label', 'Timecode', 'Category', 'Usage', 'Note', 'User'],
            ...eventsToExport.map(hp => {
                const dept = hp.department || 'music';
                const deptConfig = this.departments[dept];
                const markerConfig = deptConfig.markers.find(m => m.value === hp.type);
                const markerLabel = markerConfig ? markerConfig.label : hp.type;
                
                // Format category and usage
                const categoryLabels = {
                    'source': 'Source Music',
                    'underscore': 'Underscore'
                };
                const usageLabels = {
                    'bg-inst': 'Background Instrumental',
                    'bg-vocal': 'Background Vocal',
                    'vis-inst': 'Visual Instrumental',
                    'vis-vocal': 'Visual Vocal',
                    'title-credits': 'Title Credits',
                    'end-credits': 'End Credits'
                };
                
                const category = hp.category ? categoryLabels[hp.category] : '';
                const usage = hp.usage ? usageLabels[hp.usage] : '';
                
                return [
                    deptConfig.name,
                    hp.type || 'hit-point',
                    markerLabel,
                    hp.timecode,
                    category,
                    usage,
                    csvCell(hp.note),
                    csvCell(hp.user || 'Unknown')
                ];
            })
        ].map(row => row.join(',')).join('\n');
        
        // Create JSON export
        const jsonContent = JSON.stringify(eventsToExport, null, 2);
        
        // Create EDL export (CMX 3600 format)
        let edlContent = `TITLE: ${projectName}\nFCM: NON-DROP FRAME\n\n`;
        eventsToExport.forEach((hp, index) => {
            const eventNum = String(index + 1).padStart(3, '0');
            const dept = hp.department || 'music';
            const deptConfig = this.departments[dept];
            const markerConfig = deptConfig.markers.find(m => m.value === hp.type);
            const markerLabel = markerConfig ? markerConfig.label : hp.type;
            
            // EDL format uses source in/out and record in/out
            // For markers, we use the same timecode for all (since they're points, not clips)
            const tc = hp.timecode;
            
            edlContent += `${eventNum}  AX       V     C        ${tc} ${tc} ${tc} ${tc}\n`;
            edlContent += `* FROM CLIP NAME: ${markerLabel}\n`;
            edlContent += `* COMMENT: [${deptConfig.name}] ${hp.note}\n`;
            if (hp.user) {
                edlContent += `* USER: ${hp.user}\n`;
            }
            edlContent += `\n`;
        });
        
        // Download only selected formats with staggered delays
        let delay = 0;
        
        if (exportCSV) {
            setTimeout(() => {
                this.downloadFile(csvContent, `${safeProjectName} - Events List - FilmSpotter.csv`, 'text/csv');
            }, delay);
            delay += 500;
        }
        
        if (exportJSON) {
            setTimeout(() => {
                this.downloadFile(jsonContent, `${safeProjectName} - Events List - FilmSpotter.json`, 'application/json');
            }, delay);
            delay += 500;
        }
        
        if (exportEDL) {
            setTimeout(() => {
                this.downloadFile(edlContent, `${safeProjectName} - Events List - FilmSpotter.edl`, 'text/plain');
            }, delay);
        }
        
        // MIDI Export
        if (exportMIDI) {
            const midiBytes = this.generateMIDI(eventsToExport);
            setTimeout(() => {
                this.downloadFile(midiBytes, `${safeProjectName} - Markers - FilmSpotter.mid`, 'audio/midi');
            }, delay);
        }
    },
    
    quickDownloadMarkers() {
        // One-click CSV download of all markers (used from Leave Session modals)
        if (!this.storage.hitPoints || this.storage.hitPoints.length === 0) {
            this.showMessage('No markers to download', true);
            return;
        }
        
        const projectName = this.sessionName || document.getElementById('projectNameInput')?.value?.trim() || 'FilmSpotter';
        const safeProjectName = projectName.replace(/[^a-z0-9]/gi, '_');
        
        const sortedEvents = [...this.storage.hitPoints].sort((a, b) => a.time - b.time);
        
        const categoryLabels = {
            'source': 'Source Music',
            'underscore': 'Underscore'
        };
        const usageLabels = {
            'bg-inst': 'Background Instrumental',
            'bg-vocal': 'Background Vocal',
            'vis-inst': 'Visual Instrumental',
            'vis-vocal': 'Visual Vocal',
            'title-credits': 'Title Credits',
            'end-credits': 'End Credits'
        };
        
        const csvContent = [
            ['Department', 'Type', 'Marker Label', 'Timecode', 'Category', 'Usage', 'Note', 'User'],
            ...sortedEvents.map(hp => {
                const dept = hp.department || 'music';
                const deptConfig = this.departments[dept];
                const markerConfig = deptConfig.markers.find(m => m.value === hp.type);
                const markerLabel = markerConfig ? markerConfig.label : hp.type;
                const category = hp.category ? (categoryLabels[hp.category] || hp.category) : '';
                const usage = hp.usage ? (usageLabels[hp.usage] || hp.usage) : '';
                return [
                    deptConfig.name,
                    hp.type || 'hit-point',
                    markerLabel,
                    hp.timecode,
                    category,
                    usage,
                    csvCell(hp.note),
                    csvCell(hp.user || 'Unknown')
                ];
            })
        ].map(row => row.join(',')).join('\n');
        
        this.downloadFile(csvContent, `${safeProjectName} - Events List - FilmSpotter.csv`, 'text/csv');
        this.showMessage(`✓ Downloaded ${sortedEvents.length} markers`);
    },
    
    generateMIDI(events) {
        // MIDI File Format (Type 1, single track with markers)
        // Based on Standard MIDI File format 1.0
        
        const ticksPerQuarter = 480; // Standard resolution
        
        // Helper functions for MIDI encoding
        const writeVarLen = (value) => {
            let buffer = [];
            buffer.push(value & 0x7F);
            value >>= 7;
            while (value > 0) {
                buffer.unshift((value & 0x7F) | 0x80);
                value >>= 7;
            }
            return buffer;
        };
        
        const writeString = (str) => {
            return Array.from(new TextEncoder().encode(str));
        };
        
        const write32 = (value) => {
            return [
                (value >> 24) & 0xFF,
                (value >> 16) & 0xFF,
                (value >> 8) & 0xFF,
                value & 0xFF
            ];
        };
        
        const write16 = (value) => {
            return [
                (value >> 8) & 0xFF,
                value & 0xFF
            ];
        };
        
        // Calculate tempo (microseconds per quarter note for 23.976 fps)
        // Using 120 BPM as base tempo
        const microsecondsPerQuarter = 500000; // 120 BPM
        
        // Build track data
        let trackData = [];
        
        // Track header: Set tempo
        trackData.push(
            ...writeVarLen(0), // Delta time 0
            0xFF, 0x51, 0x03, // Meta event: Set Tempo
            ...write32(microsecondsPerQuarter).slice(1) // 3 bytes for tempo
        );
        
        // Track header: Time signature (4/4)
        trackData.push(
            ...writeVarLen(0), // Delta time 0
            0xFF, 0x58, 0x04, // Meta event: Time Signature
            0x04, 0x02, 0x18, 0x08 // 4/4 time
        );
        
        // Sort events by time
        const sortedEvents = [...events].sort((a, b) => a.time - b.time);
        
        // Add markers for each event
        sortedEvents.forEach((event, index) => {
            // Convert time in seconds to MIDI ticks
            // ticks = (seconds * ticksPerQuarter * 1000000) / microsecondsPerQuarter
            const ticks = Math.round((event.time * ticksPerQuarter * 1000000) / microsecondsPerQuarter);
            
            // Delta time from previous event
            const prevTicks = index > 0 
                ? Math.round((sortedEvents[index - 1].time * ticksPerQuarter * 1000000) / microsecondsPerQuarter)
                : 0;
            const deltaTime = ticks - prevTicks;
            
            // Marker text: Use first word of note, or fallback to label
            let markerText = event.note || '';
            
            // Extract first word (before space, dash, comma, etc.)
            const firstWord = markerText.trim().split(/[\s\-,;:]+/)[0];
            
            // Use first word if it exists, otherwise use the label
            if (firstWord && firstWord !== 'Unmarked') {
                markerText = firstWord;
            } else {
                // Fallback to label if no note or note is just "Unmarked marker"
                const dept = event.department || 'music';
                const deptConfig = this.departments[dept];
                const markerConfig = deptConfig.markers.find(m => m.value === event.type);
                markerText = markerConfig ? markerConfig.label : event.type;
            }
            
            // MIDI Marker event (FF 06)
            const markerBytes = writeString(markerText);
            trackData.push(
                ...writeVarLen(deltaTime),
                0xFF, 0x06, // Meta event: Marker
                markerBytes.length, // Length of marker text
                ...markerBytes
            );
        });
        
        // End of track
        trackData.push(
            ...writeVarLen(0), // Delta time 0
            0xFF, 0x2F, 0x00 // Meta event: End of Track
        );
        
        // Build complete MIDI file
        const midiFile = [];
        
        // Header chunk
        midiFile.push(
            0x4D, 0x54, 0x68, 0x64, // "MThd"
            ...write32(6), // Header length
            ...write16(0), // Format 0 (single track)
            ...write16(1), // Number of tracks
            ...write16(ticksPerQuarter) // Ticks per quarter note
        );
        
        // Track chunk
        midiFile.push(
            0x4D, 0x54, 0x72, 0x6B, // "MTrk"
            ...write32(trackData.length), // Track length
            ...trackData
        );
        
        return new Uint8Array(midiFile);
    },
    
    downloadFile(content, filename, mimeType) {
        const blob = new Blob([content], { type: mimeType });
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = filename;
        document.body.appendChild(a);
        a.click();
        document.body.removeChild(a);
        URL.revokeObjectURL(url);
    },
    
    async makeHost(participantId) {
        if (!this.isHost) {
            alert('Only the host can transfer host status');
            return;
        }
        
        if (!confirm('Transfer host status to this user?')) {
            return;
        }
        
        try {
            // Make the new user host FIRST (we must still be host to do this), then step down.
            await this.db.collection('sessions').doc(this.sessionId)
                .collection('participants').doc(participantId).update({
                    isHost: true,
                    canMark: true,
                    canChat: true,
                    canControl: true
                });
            
            await this.db.collection('sessions').doc(this.sessionId)
                .collection('participants').doc(this.myParticipantId).update({
                    isHost: false
                });
            
            this.isHost = false;
            this.showMessage('✓ Host status transferred');
        } catch (error) {
            console.error('Error transferring host:', error);
            alert('Failed to transfer host status');
        }
    },
    
    async togglePermission(participantId, permission) {
        if (!this.isHost) {
            alert('Only the host can change permissions');
            return;
        }
        
        try {
            // Get current participant data
            const participantDoc = await this.db.collection('sessions').doc(this.sessionId)
                .collection('participants').doc(participantId).get();
            
            if (!participantDoc.exists) return;
            
            const participantData = participantDoc.data();
            
            // Map permission type to field name
            let permField;
            let permName;
            if (permission === 'mark') {
                permField = 'canMark';
                permName = 'marking';
            } else if (permission === 'chat') {
                permField = 'canChat';
                permName = 'chat';
            } else if (permission === 'control') {
                permField = 'canControl';
                permName = 'playback control';
            } else if (permission === 'copylink') {
                permField = 'canCopyLink';
                permName = 'link sharing';
            }
            
            // canCopyLink defaults to true when undefined, so toggle from the
            // effective value rather than the raw (possibly undefined) field
            const currentValue = permField === 'canCopyLink' 
                ? participantData[permField] !== false 
                : !!participantData[permField];
            const newValue = !currentValue;
            
            await this.db.collection('sessions').doc(this.sessionId)
                .collection('participants').doc(participantId).update({
                    [permField]: newValue
                });
            
            const action = newValue ? 'enabled' : 'disabled';
            this.showMessage(`✓ ${permName} ${action} for ${participantData.name}`);
        } catch (error) {
            console.error('Error toggling permission:', error);
            alert('Failed to change permission');
        }
    },
    
    async kickUser(participantId) {
        if (!this.isHost) {
            alert('Only the host can kick users');
            return;
        }
        
        if (!confirm('Kick this user from the session?')) {
            return;
        }
        
        try {
            await this.db.collection('sessions').doc(this.sessionId)
                .collection('participants').doc(participantId).delete();
            
            this.showMessage('✓ User kicked');
        } catch (error) {
            console.error('Error kicking user:', error);
            alert('Failed to kick user');
        }
    },
    
    leaveSession() {
        // Different options for host vs guest
        if (this.isHost) {
            // Show modal with 3 button choices
            document.getElementById('leaveSessionModal').classList.remove('hidden');
        } else {
            // Show guest confirmation modal
            document.getElementById('guestLeaveModal').classList.remove('hidden');
        }
    },
    
    closeLeaveSessionModal() {
        document.getElementById('leaveSessionModal').classList.add('hidden');
    },
    
    closeGuestLeaveModal() {
        document.getElementById('guestLeaveModal').classList.add('hidden');
    },
    
    confirmLeaveAsGuest() {
        this.closeGuestLeaveModal();
        this.leaveAsGuest();
    },
    
    async endSessionForAll() {
        this.closeLeaveSessionModal();
        this.endingSession = true;
        if (this.voice) { try { await this.voice.leave(true); } catch (e) {} }
        
        try {
            const ref = this.db.collection('sessions').doc(this.sessionId);
            // Close it: everyone is told and sent out. Markers and chat are KEPT (see My sessions).
            await ref.set({ endedAt: firebase.firestore.FieldValue.serverTimestamp(), lastUpdated: firebase.firestore.FieldValue.serverTimestamp() }, { merge: true });
            // Tidy the live-only parts: who is in the room, and call handshake leftovers
            for (const sub of ['voice', 'signals', 'participants']) {
                const snap = await ref.collection(sub).get();
                await Promise.all(snap.docs.filter(d => !(sub === 'participants' && d.id === this.myParticipantId)).map(d => d.ref.delete()));
            }
            if (this.participantHeartbeat) clearInterval(this.participantHeartbeat);
            // Free plan keeps your latest sessions; older finished ones are removed
            let removed = [];
            if (window.FSAuth) { try { removed = await FSAuth.pruneOldSessions(this.sessionId); } catch (e) { console.warn('prune failed', e); } }
            try { await ref.collection('participants').doc(this.myParticipantId).delete(); } catch (e) {}
            localStorage.removeItem('film-spotter-session-id');
            alert('Session ended.' + (removed.length ? '\n\nThe free plan keeps your latest ' + FSAuth.FREE_SESSION_LIMIT + ' sessions, so the oldest one ("' + removed[0] + '") was removed.' : '\n\nIt is saved in My sessions with its markers and chat.'));
            location.reload();
        } catch (error) {
            console.error('❌ Error ending session:', error);
            alert('Error ending session. Check console.');
        }
    },
    
    async leaveAndTransferHost() {
        this.leavingOnPurpose = true;
        this.closeLeaveSessionModal();
        if (this.voice) { try { await this.voice.leave(true); } catch (e) {} }
        
        try {
            // Get all other participants
            const participantsSnapshot = await this.db.collection('sessions').doc(this.sessionId)
                .collection('participants').get();
            
            const otherParticipants = [];
            participantsSnapshot.forEach(doc => {
                const data = doc.data();
                if (data.id !== this.myParticipantId) {
                    otherParticipants.push(data);
                }
            });
            
            if (otherParticipants.length > 0) {
                // Transfer host to first other participant
                const newHost = otherParticipants[0];
                await this.db.collection('sessions').doc(this.sessionId)
                    .collection('participants').doc(newHost.id).update({
                        isHost: true
                    });
                
                console.log(`👑 Transferred host to ${newHost.name}`);
            }
            
            // Remove ourselves
            await this.db.collection('sessions').doc(this.sessionId)
                .collection('participants').doc(this.myParticipantId).delete();
            
            // Clear heartbeat
            if (this.participantHeartbeat) {
                clearInterval(this.participantHeartbeat);
            }
            
            // Clear local storage
            localStorage.removeItem('film-spotter-session-id');
            
            alert('You have left the session. Session continues for others.');
            location.reload();
        } catch (error) {
            console.error('❌ Error leaving session:', error);
            alert('Error leaving session. Check console.');
        }
    },
    
    async leaveAsGuest() {
        this.leavingOnPurpose = true;
        if (this.voice) { try { await this.voice.leave(true); } catch (e) {} }
        try {
            // Remove ourselves from participants
            await this.db.collection('sessions').doc(this.sessionId)
                .collection('participants').doc(this.myParticipantId).delete();
            
            // Clear heartbeat
            if (this.participantHeartbeat) {
                clearInterval(this.participantHeartbeat);
            }
            
            // Clear local storage
            localStorage.removeItem('film-spotter-session-id');
            
            console.log('👋 Left session');
            location.reload();
        } catch (error) {
            console.error('❌ Error leaving session:', error);
            alert('Error leaving session. Check console.');
        }
    },
    
    startUpdateLoop() {
        // Refresh chat every 2 seconds
        // Hit points are handled by Firebase realtime listener
        this.updateInterval = setInterval(async () => {
            await this.refreshChat();
        }, 2000);
    }
};

// Initialize app when page loads
window.addEventListener('DOMContentLoaded', () => {
    app.init();
});
