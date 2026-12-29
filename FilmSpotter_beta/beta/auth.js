/* FilmSpotter accounts (Pro Phase 1).
 *
 * Everyone gets a quiet "anonymous" identity automatically, so the database can tell people apart
 * without making anyone sign up. Signing in with Google LINKS to that same identity, so anything you
 * made before signing in stays yours, and it follows you to any device.
 *
 * If sign-in is not available (project not set up yet, blocked network) the app keeps working
 * exactly as before. Nothing here is allowed to break the session screen.
 */
(function () {
    const Auth = {
        user: null,
        FREE_SESSION_LIMIT: 5,      // free plan keeps the latest 5 sessions (Pro will lift this)
        available: false,
        _ready: null,

        /** Resolves once we know who (if anyone) is signed in. Never rejects, never waits long. */
        ready() {
            if (this._ready) return this._ready;
            this._ready = new Promise((resolve) => {
                if (!firebase.auth) { resolve(null); return; }
                const timer = setTimeout(() => resolve(null), 8000);
                let started = false;
                firebase.auth().onAuthStateChanged(async (u) => {
                    this.user = u;
                    this.renderAccount();
                    if (u) { this.available = true; clearTimeout(timer); resolve(u); return; }
                    if (!started) {
                        started = true;
                        try { await firebase.auth().signInAnonymously(); }            // listener fires again with the new user
                        catch (e) { console.warn('Anonymous identity unavailable:', e.code || e.message); clearTimeout(timer); resolve(null); }
                    }
                });
            });
            return this._ready;
        },

        get uid() { return this.user ? this.user.uid : null; },
        get isSignedIn() { return !!this.user && !this.user.isAnonymous; },

        async signInWithGoogle() {
            const provider = new firebase.auth.GoogleAuthProvider();
            try {
                if (this.user && this.user.isAnonymous) {
                    try { await this.user.linkWithPopup(provider); }            // keeps the same uid, so earlier sessions stay yours
                    catch (e) {
                        if (e.code === 'auth/credential-already-in-use' && e.credential) {
                            // This Google account already exists (used on another device): switch to it.
                            await firebase.auth().signInWithCredential(e.credential);
                        } else throw e;
                    }
                } else {
                    await firebase.auth().signInWithPopup(provider);
                }
                this.user = firebase.auth().currentUser;
                this.renderAccount();
                if (window.app) app.showMessage('Signed in as ' + (this.user.displayName || this.user.email));
            } catch (e) {
                if (e.code === 'auth/popup-closed-by-user' || e.code === 'auth/cancelled-popup-request') return;
                console.error('Sign-in failed', e);
                if (window.app) app.showMessage('Sign-in did not work: ' + (e.code || e.message), true);
            }
        },

        async signOut() {
            if (!confirm('Sign out? Sessions you started while signed in will not be listed in My sessions until you sign in again.')) return;
            await firebase.auth().signOut();           // listener signs in a fresh anonymous identity
            this.user = null;
            location.reload();
        },

        renderAccount() {
            const el = document.getElementById('accountArea');
            if (!el) return;
            if (!this.available && !this.user) { el.innerHTML = ''; return; }
            const e = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
            if (this.isSignedIn) {
                const name = this.user.displayName || this.user.email || 'Account';
                const photo = this.user.photoURL ? `<img class="acct-photo" src="${e(this.user.photoURL)}" alt="" referrerpolicy="no-referrer">` : '';
                el.innerHTML = `<button class="btn btn-secondary btn-sm" id="mySessionsBtn" onclick="FSAuth.openMySessions()">My sessions</button>
                    <span class="acct-chip" title="${e(this.user.email || '')}">${photo}<span class="acct-name">${e(name)}</span></span>
                    <button class="btn btn-ghost btn-sm" onclick="FSAuth.signOut()">Sign out</button>`;
            } else {
                el.innerHTML = `<button class="btn btn-secondary btn-sm" id="mySessionsBtn" onclick="FSAuth.openMySessions()">My sessions</button>
                    <button class="btn btn-primary btn-sm" id="googleSignInBtn" onclick="FSAuth.signInWithGoogle()">Sign in with Google</button>`;
            }
        },

        /* ---------- My sessions ---------- */
        async openMySessions() {
            const modal = document.getElementById('mySessionsModal');
            const body = document.getElementById('mySessionsBody');
            if (!modal || !body) return;
            modal.classList.remove('hidden');
            const hint = this.isSignedIn ? '' :
                `<div class="ms-note">You are not signed in, so these sessions are tied to this browser only. <a href="#" onclick="FSAuth.signInWithGoogle(); return false;">Sign in with Google</a> to keep them on every device.</div>`;
            const who = () => `<div class="ms-who">${this.isSignedIn ? 'Signed in as ' + (this.user.email || this.user.displayName) : 'Not signed in'} · ID ${this.uid ? this.uid.slice(0, 6) : 'none'}</div>`;
            body.innerHTML = hint + '<div class="ms-empty">Loading…</div>' + who();
            try {
                if (!this.uid) throw new Error('not-ready');
                const snap = await app.db.collection('sessions').where('ownerUid', '==', this.uid).get();
                const rows = snap.docs.map(d => ({ id: d.id, ...d.data() }));
                rows.sort((a, b) => ((b.lastUpdated && b.lastUpdated.seconds) || 0) - ((a.lastUpdated && a.lastUpdated.seconds) || 0));
                if (!rows.length) { body.innerHTML = hint + '<div class="ms-empty">No sessions are saved under this sign-in yet.<br><span style="font-size:12px">Sessions started while using a different browser, or before you signed in on this one, may be listed under a different ID.</span></div>' + who(); return; }
                const fmt = (t) => t && t.seconds ? new Date(t.seconds * 1000).toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' }) : '';
                const esc = window.esc || ((s) => String(s));
                body.innerHTML = hint + `<div class="ms-note">The free plan keeps your latest ${this.FREE_SESSION_LIMIT} sessions (${rows.length} saved).</div>` + rows.map(r => `
                    <div class="ms-row">
                        <div class="ms-main">
                            <div class="ms-title">${esc(r.sessionName || r.id)}${r.endedAt ? ' <span class="ms-badge">Ended</span>' : ' <span class="ms-badge live">Open</span>'}</div>
                            <div class="ms-sub">${esc(r.projectName || 'Untitled project')}${fmt(r.lastUpdated) ? ' · last used ' + esc(fmt(r.lastUpdated)) : ''}</div>
                        </div>
                        <div class="ms-actions">
                            <button class="btn btn-primary btn-sm" onclick="FSAuth.openSession(${jsArg(r.id)})">${r.endedAt ? 'Reopen' : 'Open'}</button>
                            <button class="btn btn-secondary btn-sm" onclick="FSAuth.copyLink(${jsArg(r.id)})">Copy link</button>
                            <button class="btn btn-danger btn-sm" onclick="FSAuth.deleteSession(${jsArg(r.id)}, ${jsArg(r.sessionName || r.id)})">Delete</button>
                        </div>
                    </div>`).join('') + who();
            } catch (e) {
                console.warn('My sessions failed', e);
                body.innerHTML = hint + '<div class="ms-empty">Could not load your sessions: ' + (e.code || e.message) + '</div>' + who();
            }
        },
        closeMySessions() { document.getElementById('mySessionsModal').classList.add('hidden'); },

        /** Free plan: keep the latest N sessions. Only FINISHED sessions are ever removed, never a live one. */
        async pruneOldSessions(keepId) {
            if (!this.uid) return [];
            const snap = await app.db.collection('sessions').where('ownerUid', '==', this.uid).get();
            const rows = snap.docs.map(d => ({ id: d.id, ...d.data() }));
            rows.sort((x, y) => ((y.lastUpdated && y.lastUpdated.seconds) || 1e12) - ((x.lastUpdated && x.lastUpdated.seconds) || 1e12));
            const extra = rows.slice(this.FREE_SESSION_LIMIT).filter(r => r.endedAt && r.id !== keepId).reverse();
            const names = [];
            for (const r of extra) { await this.wipeSession(r.id); names.push(r.sessionName || r.id); }
            return names;
        },
        async wipeSession(id) {
            const ref = app.db.collection('sessions').doc(id);
            for (const sub of ['markers', 'chat', 'participants', 'voice', 'signals', 'private']) {
                const s = await ref.collection(sub).get();
                await Promise.all(s.docs.map(d => d.ref.delete()));
            }
            await ref.delete();
        },

        openSession(id) {
            // Opening as the owner: reuse the saved session id so you come back as host.
            localStorage.setItem('film-spotter-session-id', id);
            location.href = location.pathname + '?mysession=' + encodeURIComponent(id);
        },
        copyLink(id) {
            const url = location.origin + location.pathname + '?session=' + encodeURIComponent(id);
            (navigator.clipboard ? navigator.clipboard.writeText(url) : Promise.reject()).then(
                () => app.showMessage('Guest link copied'), () => prompt('Copy this link:', url));
        },
        async deleteSession(id, name) {
            if (!confirm('Delete "' + name + '" for everyone, including all its markers and chat? This cannot be undone.')) return;
            try {
                await this.wipeSession(id);
                this.openMySessions();
            } catch (e) { console.error(e); app.showMessage('Could not delete that session', true); }
        }
    };
    window.FSAuth = Auth;
})();
