/* ==========================================================================
   FilmSpotter — Voice & video calling (peer-to-peer WebRTC mesh)

   - Audio and (optional) small video tiles travel directly between browsers.
     The movie is NOT sent through here; everyone still streams it from the
     host's source. Nothing is recorded or stored.
   - Firestore is only used as the "phone book" and for the connection
     handshake (sessions/{id}/voice and sessions/{id}/signals).
   - Everyone joins MUTED, camera OFF. Joining is opt-in.
   - Limits: 8 people on voice; 5 camera seats, first come first served (everyone else stays voice-only).

   Depends on the global `app` object from index.html.
   ========================================================================== */
(function () {
    'use strict';

    // STUN lets most home/office networks connect directly. A few strict corporate
    // networks need a TURN relay as well: add one here when Pro launches, e.g.
    // { urls: 'turn:turn.example.com:3478', username: '...', credential: '...' }
    const ICE_CONFIG = {
        iceServers: [
            { urls: 'stun:stun.l.google.com:19302' },
            { urls: 'stun:stun1.l.google.com:19302' }
        ]
    };
    const MAX_VOICE = 8;          // people in a call
    const MAX_VIDEO = 5;          // camera "seats": the first 5 cameras stay on, everyone else is voice-only
    const HEARTBEAT_MS = 15000;
    const STALE_MS = 50000;       // a call member with no heartbeat for this long is treated as gone
    const CONNECT_TIMEOUT_MS = 20000;
    const SPEAK_THRESHOLD = 0.035;

    const V = {
        joined: false,
        listenOnly: false,     // joined without a microphone (permission denied / none found)
        muted: true,
        camOn: false,
        camAt: 0,
        joinedAt: 0,
        micStream: null,
        micTrack: null,
        camStream: null,
        camTrack: null,
        peers: {},             // remoteId -> { pc, audioEl, videoStream, initiator, timer, pending: [] }
        roster: {},            // id -> { name, joinedAt, muted, cam }
        unsubs: [],
        heartbeat: null,
        pendingLeave: null,
        audioCtx: null,
        analysers: {},         // id -> { analyser, data, speaking }
        levelTimer: null,
        tiles: {},             // id -> { el, videoEl }

        // ------------------------------------------------------------ call awareness (before you join)
        liveCount: 0,
        _announcedLive: false,
        _watchUnsub: null,

        /** Quietly count who is in the call, even if I have not joined, so nobody misses that a call is going. */
        watchCall() {
            if (this._watchUnsub || !app.db || !app.sessionId) return;
            this._watchUnsub = this.sessionRef().collection('voice').onSnapshot(snap => {
                const toMs = t => (t && typeof t.toMillis === 'function') ? t.toMillis() : null;
                const docs = []; snap.forEach(d => docs.push(d.data()));
                let newest = 0; docs.forEach(d => { const t = toMs(d.ts); if (t && t > newest) newest = t; });
                const n = docs.filter(d => { const t = toMs(d.ts); return t === null || newest - t <= STALE_MS; }).length;
                const before = this.liveCount;
                this.liveCount = n;
                if (!this.joined) {
                    if (n > 0 && !this._announcedLive) {
                        this._announcedLive = true;
                        this.toast('Voice chat is live (' + n + ' in the call). Press "Join call" in the sidebar to talk. You join muted.');
                    }
                    if (n === 0) this._announcedLive = false;
                    if (n !== before) this.renderCallUI();
                }
            }, () => {});
        },

        // ------------------------------------------------------------ helpers
        sessionRef() { return app.db.collection('sessions').doc(app.sessionId); },
        myId() { return app.myParticipantId; },
        toast(msg, isError) { try { app.showMessage(msg, !!isError); } catch (e) { console.log(msg); } },
        el(id) { return document.getElementById(id); },

        // Higher (joinedAt, id) is the "newer" member and is the one who makes the call.
        iInitiate(remoteId) {
            const me = this.roster[this.myId()] || { joinedAt: this.joinedAt };
            const them = this.roster[remoteId];
            if (!them) return false;
            if (me.joinedAt !== them.joinedAt) return me.joinedAt > them.joinedAt;
            return this.myId() > remoteId;
        },

        liveRosterIds() { return Object.keys(this.roster); },

        // ------------------------------------------------------------ join / leave
        async join() {
            this.blurFocus();
            if (this.joined) return;
            if (!app.db || !app.sessionId || !app.myParticipantId) {
                this.toast('Enter a session first, then join voice.', true);
                return;
            }
            if (!window.RTCPeerConnection) {
                this.toast('This browser does not support voice chat.', true);
                return;
            }
            if (this.liveRosterIds().filter(id => id !== this.myId()).length >= MAX_VOICE) {
                this.toast('This call is full (' + MAX_VOICE + ' people).', true);
                return;
            }

            this.setJoining(true);

            // Unlock audio NOW, while we are still inside the click (Safari is strict about this).
            // Never wait on it: a suspended context must not be able to stall joining.
            try {
                this.audioCtx = this.audioCtx || new (window.AudioContext || window.webkitAudioContext)();
                if (this.audioCtx.state === 'suspended') this.audioCtx.resume().catch(() => {});
            } catch (e) { console.warn('AudioContext unavailable:', e); }

            if (this.pendingLeave) { try { await this.pendingLeave; } catch (e) {} }

            // Microphone: start muted. If it is blocked (or the prompt is ignored) we still join as a listener.
            this.listenOnly = false;
            try {
                const gum = navigator.mediaDevices.getUserMedia({
                    audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true, channelCount: 1 },
                    video: false
                });
                const timeout = new Promise((_, rej) => setTimeout(() => rej(new Error('microphone prompt timed out')), 25000));
                this.micStream = await Promise.race([gum, timeout]);
                this.micTrack = this.micStream.getAudioTracks()[0];
                this.micTrack.enabled = false;   // muted by default
            } catch (e) {
                console.warn('Microphone unavailable:', e);
                this.listenOnly = true;
                this.toast('No microphone access. You joined as a listener.', true);
            }

            this.muted = true;
            this.camOn = false;
            this.joined = true;
            this.joinedAt = Date.now();
            this.roster = {};
            this.roster[this.myId()] = { name: app.userName, joinedAt: this.joinedAt, muted: true, cam: false };

            try {
                await this.sessionRef().collection('voice').doc(this.myId()).set({
                    name: app.userName,
                    joinedAt: this.joinedAt,
                    muted: true,
                    cam: false,
                    camAt: 0,
                    ts: firebase.firestore.FieldValue.serverTimestamp()
                });
            } catch (e) {
                console.error('Could not announce in call:', e);
                this.toast('Could not join voice. Check your connection.', true);
                this.setJoining(false);
                await this.leave(true);
                return;
            }

            this.listenRoster();
            this.listenSignals();
            this.heartbeat = setInterval(() => this.beat(), HEARTBEAT_MS);
            this.levelTimer = setInterval(() => this.pollLevels(), 120);
            this.setJoining(false);
            this.renderCallUI();
            if (this.micTrack) this.attachAnalyser(this.myId(), this.micStream);
        },

        joinLabel() { return this.liveCount > 0 ? 'Join call (' + this.liveCount + ')' : 'Join voice'; },

        setJoining(on) {
            const b = this.el('callJoinBtn');
            if (!b) return;
            b.disabled = !!on;
            b.textContent = on ? 'Joining...' : this.joinLabel();
        },

        async leave(quiet) {
            this.blurFocus();
            const wasJoined = this.joined;
            this.joined = false;

            this.unsubs.forEach(u => { try { u(); } catch (e) {} });
            this.unsubs = [];
            if (this.heartbeat) { clearInterval(this.heartbeat); this.heartbeat = null; }
            if (this.levelTimer) { clearInterval(this.levelTimer); this.levelTimer = null; }

            Object.keys(this.peers).forEach(id => this.closePeer(id));
            [this.micStream, this.camStream].forEach(s => { if (s) s.getTracks().forEach(t => t.stop()); });
            this.micStream = this.micTrack = this.camStream = this.camTrack = null;
            this.camOn = false;
            this.muted = true;
            this.analysers = {};

            const tiles = this.el('callTiles');
            if (tiles) tiles.innerHTML = '';
            this.tiles = {};
            this.roster = {};

            if (wasJoined && app.db && app.sessionId && this.myId()) {
                // Remember the cleanup so a quick re-join can wait for it (otherwise a late
                // "I left" could erase the new "I joined").
                this.pendingLeave = this.sessionRef().collection('voice').doc(this.myId()).delete().catch(() => {});
                await this.pendingLeave;
                this.pendingLeave = null;
            }
            this.renderCallUI();
            if (!quiet && wasJoined) this.toast('You left the call');
        },

        async beat() {
            if (!this.joined) return;
            try {
                await this.sessionRef().collection('voice').doc(this.myId()).update({
                    ts: firebase.firestore.FieldValue.serverTimestamp()
                });
            } catch (e) { /* doc may have been removed (session ended) */ }
        },

        // ------------------------------------------------------------ roster
        listenRoster() {
            const unsub = this.sessionRef().collection('voice').onSnapshot(snap => {
                if (!this.joined) return;
                const docs = [];
                snap.forEach(d => docs.push({ id: d.id, data: d.data() }));
                const toMs = t => (t && typeof t.toMillis === 'function') ? t.toMillis() : null;
                let newest = 0;
                docs.forEach(d => { const t = toMs(d.data.ts); if (t && t > newest) newest = t; });

                const next = {};
                docs.forEach(d => {
                    const t = toMs(d.data.ts);
                    // pending server timestamp (null) = just written = live
                    if (t !== null && newest - t > STALE_MS && d.id !== this.myId()) return;
                    next[d.id] = {
                        name: d.data.name || 'Guest',
                        joinedAt: d.data.joinedAt || 0,
                        muted: d.data.muted !== false,
                        cam: !!d.data.cam,
                        camAt: d.data.camAt || 0,
                        hostMuted: !!d.data.hostMuted,
                        hostCamOff: !!d.data.hostCamOff,
                        hostRemoved: !!d.data.hostRemoved
                    };
                });
                // I am always in my own roster, even before the first snapshot includes me
                if (!next[this.myId()]) next[this.myId()] = { name: app.userName, joinedAt: this.joinedAt, muted: this.muted, cam: this.camOn, camAt: this.camAt || 0 };
                this.roster = next;
                if (this.applyHostActions()) return;

                // Drop connections to people who left
                Object.keys(this.peers).forEach(id => { if (!next[id]) this.closePeer(id); });
                // Call people who joined before me
                Object.keys(next).forEach(id => {
                    if (id === this.myId()) return;
                    if (!this.peers[id] && this.iInitiate(id)) this.connect(id);
                });

                this.enforceVideoCap();
                this.renderCallUI();
            }, err => console.error('Voice roster listener error:', err));
            this.unsubs.push(unsub);
        },

        count() { return this.liveRosterIds().length; },

        // ------------------------------------------------------------ host controls
        /** Do what the host asked for me, and honour it for everyone else too. Returns true if I was removed. */
        applyHostActions() {
            const me = this.roster[this.myId()] || {};
            if (me.hostRemoved) {
                this.toast('The host removed you from the call.', true);
                this.leave(true);
                return true;
            }
            if (me.hostMuted) {
                if (!this._hostMutedMe) this.toast('The host muted your microphone.', true);
                if (!this.muted || (this.micTrack && this.micTrack.enabled)) {
                    this.muted = true;
                    if (this.micTrack) this.micTrack.enabled = false;
                    this.setMyState({ muted: true });
                }
            }
            this._hostMutedMe = !!me.hostMuted;
            if (me.hostCamOff) {
                if (!this._hostCamOffMe) this.toast('The host turned your camera off.', true);
                if (this.camOn) this.stopCamera();
            }
            this._hostCamOffMe = !!me.hostCamOff;
            // Everyone else's browser also silences a host-muted person, so it holds even if their own page misbehaves.
            Object.keys(this.peers).forEach(id => {
                const r = this.roster[id], el = this.peers[id].audioEl;
                if (el) el.muted = !!(r && r.hostMuted);
            });
            return false;
        },

        async hostAct(id, patch) {
            if (!app.isHost) return;
            try { await this.sessionRef().collection('voice').doc(id).update(patch); }
            catch (e) { console.warn('Host action failed:', e); this.toast('Could not do that. Try again.', true); }
        },
        hostToggleMute(id) { const r = this.roster[id]; if (r) this.hostAct(id, { hostMuted: !r.hostMuted }); },
        hostToggleCam(id) { const r = this.roster[id]; if (r) this.hostAct(id, { hostCamOff: !r.hostCamOff }); },
        async hostRemove(id) {
            const r = this.roster[id]; if (!r) return;
            if (!confirm('Remove ' + (r.name || 'this person') + ' from the call? They stay in the session and can rejoin the call.')) return;
            await this.hostAct(id, { hostRemoved: true });
            setTimeout(() => { this.sessionRef().collection('voice').doc(id).delete().catch(() => {}); }, 4000);   // tidy up if their page did not
        },


        // Camera seats: people with a camera on, oldest first.
        camOrder() {
            return Object.keys(this.roster).filter(id => this.roster[id].cam)
                .sort((a, b) => (this.roster[a].camAt - this.roster[b].camAt) || (a < b ? -1 : 1));
        },
        seatsTaken() { return this.camOrder().length; },
        videoAllowed() { return this.camOn || this.seatsTaken() < MAX_VIDEO; },

        // If two people grabbed the last seat at the same moment, the later one steps back.
        enforceVideoCap() {
            if (!this.camOn) return;
            const order = this.camOrder();
            const rank = order.indexOf(this.myId());
            if (rank >= MAX_VIDEO) {
                this.stopCamera();
                this.toast('All ' + MAX_VIDEO + ' camera spots were taken. You are on voice only.');
            }
        },

        // ------------------------------------------------------------ signaling
        listenSignals() {
            const unsub = this.sessionRef().collection('signals').where('to', '==', this.myId())
                .onSnapshot(snap => {
                    snap.docChanges().forEach(ch => {
                        if (ch.type !== 'added') return;
                        const d = ch.doc.data();
                        ch.doc.ref.delete().catch(() => {});
                        if (!this.joined) return;
                        if (Date.now() - (d.ts || 0) > 60000) return;   // stale leftovers
                        this.onSignal(d).catch(e => console.error('Signal error:', e));
                    });
                }, err => console.error('Signal listener error:', err));
            this.unsubs.push(unsub);
        },

        send(to, kind, payload) {
            return this.sessionRef().collection('signals').add({
                to, from: this.myId(), kind, data: JSON.stringify(payload), ts: Date.now()
            }).catch(e => console.error('Signal send failed:', e));
        },

        async onSignal(sig) {
            const from = sig.from;
            const payload = JSON.parse(sig.data);
            if (sig.kind === 'offer') {
                if (this.peers[from]) this.closePeer(from);     // they restarted: start clean
                const peer = this.createPeer(from, false);
                await peer.pc.setRemoteDescription(payload);
                this.bindSenders(peer);
                await this.flushPending(peer);
                const answer = await peer.pc.createAnswer();
                await peer.pc.setLocalDescription(answer);
                await this.send(from, 'answer', peer.pc.localDescription.toJSON());
            } else if (sig.kind === 'answer') {
                const peer = this.peers[from];
                if (peer && peer.pc.signalingState === 'have-local-offer') {
                    await peer.pc.setRemoteDescription(payload);
                    await this.flushPending(peer);
                }
            } else if (sig.kind === 'ice') {
                const peer = this.peers[from];
                if (!peer) return;
                if (peer.pc.remoteDescription) {
                    try { await peer.pc.addIceCandidate(payload); } catch (e) { /* late candidate */ }
                } else {
                    peer.pending.push(payload);
                }
            }
        },

        async flushPending(peer) {
            const list = peer.pending.splice(0);
            for (const c of list) { try { await peer.pc.addIceCandidate(c); } catch (e) {} }
        },

        // ------------------------------------------------------------ peers
        createPeer(remoteId, initiator) {
            const pc = new RTCPeerConnection(ICE_CONFIG);
            const peer = { pc, initiator, pending: [], audioEl: null, videoStream: null, timer: null, retried: false };
            this.peers[remoteId] = peer;

            // The caller creates one audio + one video slot, so turning the camera on/off
            // later is a simple track swap with no renegotiation. The answerer instead
            // adopts the slots from the offer (see bindSenders) -- creating its own
            // would leave them unused and it would send nothing back.
            if (initiator) {
                pc.addTransceiver('audio', { direction: 'sendrecv' });
                pc.addTransceiver('video', { direction: 'sendrecv' });
                this.bindSenders(peer);
            }

            pc.onicecandidate = e => { if (e.candidate) this.send(remoteId, 'ice', e.candidate.toJSON()); };
            pc.ontrack = e => {
                if (e.track.kind === 'audio') {
                    const stream = e.streams[0] || new MediaStream([e.track]);
                    if (!peer.audioEl) {
                        const a = document.createElement('audio');
                        a.autoplay = true;
                        a.setAttribute('playsinline', '');
                        a.className = 'visually-hidden';
                        document.body.appendChild(a);
                        peer.audioEl = a;
                    }
                    peer.audioEl.srcObject = stream;
                    peer.audioEl.play().catch(() => { this.soundBlocked = true; this.renderCallUI(); });
                    this.attachAnalyser(remoteId, stream);
                } else if (e.track.kind === 'video') {
                    peer.videoStream = new MediaStream([e.track]);
                    this.renderCallUI();
                }
            };
            pc.onconnectionstatechange = () => {
                const st = pc.connectionState;
                if (st === 'connected') {
                    if (peer.timer) { clearTimeout(peer.timer); peer.timer = null; }
                } else if (st === 'failed') {
                    this.retryPeer(remoteId);
                }
                this.renderCallUI();
            };

            // Give up on a connection that never completes (e.g. the other tab was closed)
            peer.timer = setTimeout(() => {
                if (this.peers[remoteId] === peer && peer.pc.connectionState !== 'connected') {
                    const name = (this.roster[remoteId] && this.roster[remoteId].name) || 'someone';
                    if (peer.retried || !peer.initiator) {
                        this.toast("Couldn't connect to " + name + ". Try Chrome, or a different network. Use 'Copy call info' if it keeps happening.", true);
                    }
                    this.retryPeer(remoteId);
                }
            }, CONNECT_TIMEOUT_MS);
            return peer;
        },

        // Attach my mic/camera to the negotiated audio + video slots of this connection.
        bindSenders(peer) {
            peer.pc.getTransceivers().forEach(t => {
                const kind = t.receiver && t.receiver.track && t.receiver.track.kind;
                if (!kind) return;
                try { t.direction = 'sendrecv'; } catch (e) {}
                if (kind === 'audio') {
                    peer.audioSender = t.sender;
                    if (this.micTrack) t.sender.replaceTrack(this.micTrack).catch(() => {});
                    this.tuneAudioSender(t.sender);
                } else if (kind === 'video') {
                    peer.videoSender = t.sender;
                    if (this.camTrack) t.sender.replaceTrack(this.camTrack).then(() => this.limitBitrate(t.sender)).catch(() => {});
                }
            });
        },

        async connect(remoteId) {
            const peer = this.createPeer(remoteId, true);
            try {
                const offer = await peer.pc.createOffer();
                await peer.pc.setLocalDescription(offer);
                await this.send(remoteId, 'offer', peer.pc.localDescription.toJSON());
            } catch (e) {
                console.error('Offer failed:', e);
                this.closePeer(remoteId);
            }
        },

        retryPeer(remoteId) {
            const old = this.peers[remoteId];
            const wasInitiator = old && old.initiator;
            const retried = old && old.retried;
            this.closePeer(remoteId);
            // Only the original caller retries, once, and only if the person is still in the call.
            if (this.joined && wasInitiator && !retried && this.roster[remoteId]) {
                setTimeout(() => {
                    if (this.joined && this.roster[remoteId] && !this.peers[remoteId]) {
                        this.connect(remoteId).then(() => { if (this.peers[remoteId]) this.peers[remoteId].retried = true; });
                    }
                }, 1500);
            }
        },

        closePeer(remoteId) {
            const peer = this.peers[remoteId];
            if (!peer) return;
            if (peer.timer) clearTimeout(peer.timer);
            try { peer.pc.close(); } catch (e) {}
            if (peer.audioEl) { peer.audioEl.srcObject = null; peer.audioEl.remove(); }
            delete this.peers[remoteId];
            delete this.analysers[remoteId];
            this.renderCallUI();
        },

        // Voice gets a steady 64 kbps and priority over camera video, so a busy connection squeezes the pictures, not the voice.
        tuneAudioSender(sender) {
            try {
                const p = sender.getParameters();
                if (!p.encodings || !p.encodings.length) p.encodings = [{}];
                p.encodings[0].maxBitrate = 64000;
                p.encodings[0].priority = 'high';
                p.encodings[0].networkPriority = 'high';
                sender.setParameters(p).catch(() => {});
            } catch (e) {}
        },

        limitBitrate(sender) {
            try {
                const p = sender.getParameters();
                if (!p.encodings || !p.encodings.length) p.encodings = [{}];
                p.encodings[0].maxBitrate = 250000;   // small tiles don't need HD
                p.encodings[0].maxFramerate = 15;
                sender.setParameters(p).catch(() => {});
            } catch (e) {}
        },

        // ------------------------------------------------------------ mic / camera
        async setMyState(patch) {
            Object.assign(this.roster[this.myId()] || (this.roster[this.myId()] = {}), patch);
            try { await this.sessionRef().collection('voice').doc(this.myId()).update(patch); } catch (e) {}
        },

        toggleMute() {
            this.blurFocus();
            if (!this.joined) return;
            if (!this.micTrack) {
                this.toast('No microphone available. You are a listener.', true);
                return;
            }
            if (this.muted && (this.roster[this.myId()] || {}).hostMuted) {
                this.toast('The host has muted your microphone.', true);
                return;
            }
            this.muted = !this.muted;
            this.micTrack.enabled = !this.muted;
            this.setMyState({ muted: this.muted });
            this.renderCallUI();
        },

        async toggleCam() {
            this.blurFocus();
            if (!this.joined) return;
            if (this.camOn) { this.stopCamera(); return; }
            if ((this.roster[this.myId()] || {}).hostCamOff) {
                this.toast('The host has turned off your camera.', true);
                return;
            }
            if (!this.videoAllowed()) {
                this.toast('All ' + MAX_VIDEO + ' camera spots are taken. You can still talk.', true);
                return;
            }
            try {
                this.camStream = await navigator.mediaDevices.getUserMedia({
                    video: { width: { ideal: 320 }, height: { ideal: 180 }, frameRate: { ideal: 15, max: 20 } },
                    audio: false
                });
            } catch (e) {
                console.warn('Camera unavailable:', e);
                this.toast('Could not start the camera.', true);
                return;
            }
            this.camTrack = this.camStream.getVideoTracks()[0];
            this.camOn = true;
            this.camAt = Date.now();
            for (const id of Object.keys(this.peers)) {
                const s = this.peers[id].videoSender;
                if (!s) continue;
                try { await s.replaceTrack(this.camTrack); this.limitBitrate(s); } catch (e) {}
            }
            this.setMyState({ cam: true, camAt: this.camAt });
            this.renderCallUI();
        },

        stopCamera() {
            if (!this.camOn && !this.camTrack) return;
            Object.keys(this.peers).forEach(id => { try { if (this.peers[id].videoSender) this.peers[id].videoSender.replaceTrack(null); } catch (e) {} });
            if (this.camStream) this.camStream.getTracks().forEach(t => t.stop());
            this.camStream = this.camTrack = null;
            this.camOn = false;
            this.camAt = 0;
            if (this.joined) this.setMyState({ cam: false, camAt: 0 });
            this.renderCallUI();
        },

        // ------------------------------------------------------------ speaking indicator
        attachAnalyser(id, stream) {
            if (!this.audioCtx || !stream || !stream.getAudioTracks().length) return;
            try {
                const src = this.audioCtx.createMediaStreamSource(stream);
                const analyser = this.audioCtx.createAnalyser();
                analyser.fftSize = 512;
                src.connect(analyser);   // analysis only; never connected to speakers
                this.analysers[id] = { analyser, data: new Uint8Array(analyser.fftSize), speaking: false };
            } catch (e) { console.warn('Analyser failed:', e); }
        },

        pollLevels() {
            Object.keys(this.analysers).forEach(id => {
                const a = this.analysers[id];
                a.analyser.getByteTimeDomainData(a.data);
                let sum = 0;
                for (let i = 0; i < a.data.length; i++) { const v = (a.data[i] - 128) / 128; sum += v * v; }
                const rms = Math.sqrt(sum / a.data.length);
                let speaking = rms > SPEAK_THRESHOLD;
                if (id === this.myId() && this.muted) speaking = false;
                const r = this.roster[id];
                if (id !== this.myId() && r && r.muted) speaking = false;
                if (speaking !== a.speaking) {
                    a.speaking = speaking;
                    const t = this.tiles[id];
                    if (t) t.el.classList.toggle('speaking', speaking);
                }
            });
        },

        // Some browsers (Safari) block remote sound until the person clicks something.
        async unlockSound() {
            this.blurFocus();
            try { if (this.audioCtx && this.audioCtx.state === 'suspended') await this.audioCtx.resume(); } catch (e) {}
            Object.keys(this.peers).forEach(id => {
                const a = this.peers[id].audioEl;
                if (a) a.play().catch(() => {});
            });
            this.soundBlocked = false;
            this.renderCallUI();
        },

        // Plain-text report the person can paste to whoever is helping. No audio, no names.
        async copyDiagnostics() {
            this.blurFocus();
            const info = { when: new Date().toISOString(), browser: navigator.userAgent, secure: window.isSecureContext,
                joined: this.joined, listenOnly: this.listenOnly, muted: this.muted, micSettings: (this.micTrack && this.micTrack.getSettings) ? this.micTrack.getSettings() : null, headsetHint: 'ask: headphones or speakers? was the video playing while talking?', audioContext: this.audioCtx && this.audioCtx.state,
                playbackLog: (app.playLog || []).slice(-30),
                soundBlocked: !!this.soundBlocked, inCall: this.count(), peers: [] };
            for (const id of Object.keys(this.peers)) {
                const pc = this.peers[id].pc;
                const row = { who: (this.roster[id] && this.roster[id].name) || '?', connection: pc.connectionState, ice: pc.iceConnectionState, signaling: pc.signalingState };
                try {
                    const stats = await pc.getStats();
                    stats.forEach(r => {
                        if (r.type === 'candidate-pair' && r.nominated && r.state === 'succeeded') {
                            const l = stats.get(r.localCandidateId), rm = stats.get(r.remoteCandidateId);
                            row.route = (l && l.candidateType) + ' -> ' + (rm && rm.candidateType);
                        }
                        if (r.type === 'inbound-rtp' && r.kind === 'audio') {
                            row.audioBytesIn = r.bytesReceived;
                            row.audioIn = {   // crackle clues: lost packets, jitter, and how much sound the browser had to make up
                                packetsReceived: r.packetsReceived, packetsLost: r.packetsLost,
                                jitterSeconds: r.jitter,
                                concealedPercent: r.totalSamplesReceived ? Math.round(1000 * (r.concealedSamples || 0) / r.totalSamplesReceived) / 10 : undefined,
                                avgJitterBufferMs: r.jitterBufferEmittedCount ? Math.round(1000 * r.jitterBufferDelay / r.jitterBufferEmittedCount) : undefined,
                                audioLevel: r.audioLevel
                            };
                        }
                        if (r.type === 'outbound-rtp' && r.kind === 'audio') row.audioBytesOut = r.bytesSent;
                        if (r.type === 'candidate-pair' && r.nominated && r.state === 'succeeded') { row.roundTripMs = r.currentRoundTripTime != null ? Math.round(r.currentRoundTripTime * 1000) : undefined; row.outgoingKbps = r.availableOutgoingBitrate ? Math.round(r.availableOutgoingBitrate / 1000) : undefined; }
                    });
                } catch (e) { row.statsError = String(e); }
                info.peers.push(row);
            }
            const text = JSON.stringify(info, null, 2);
            try { await navigator.clipboard.writeText(text); this.toast('Call info copied. Paste it into a message.'); }
            catch (e) { window.prompt('Copy this call info:', text); }
        },

        // ------------------------------------------------------------ UI
        blurFocus() { try { if (document.activeElement && document.activeElement.blur) document.activeElement.blur(); } catch (e) {} },

        renderCallUI() {
            const body = this.el('callBody');
            const joinBtn = this.el('callJoinBtn');
            const countEl = this.el('callCount');
            if (!body || !joinBtn) return;

            body.classList.toggle('hidden', !this.joined);
            joinBtn.classList.toggle('hidden', this.joined);
            if (countEl) countEl.textContent = this.joined ? this.count() + ' in call' : (this.liveCount > 0 ? this.liveCount + ' in call' : '');
            const card = this.el('callCard');
            if (card) card.classList.toggle('call-is-live', !this.joined && this.liveCount > 0);
            if (!this.joined && !joinBtn.disabled) joinBtn.textContent = this.joinLabel();

            const mic = this.el('callMicBtn');
            const cam = this.el('callCamBtn');
            if (mic) {
                mic.classList.toggle('is-muted', this.muted);
                mic.classList.toggle('is-live', !this.muted);
                const hm = !!(this.roster[this.myId()] || {}).hostMuted;
                mic.querySelector('.lbl-text').textContent = this.listenOnly ? 'No mic' : (hm ? 'Muted by host' : (this.muted ? 'Muted' : 'Live'));
                mic.disabled = this.listenOnly || hm;
                mic.title = this.muted ? 'Unmute your microphone' : 'Mute your microphone';
            }
            if (cam) {
                cam.classList.toggle('active', this.camOn);
                cam.querySelector('.lbl-text').textContent = this.camOn ? 'Camera on' : 'Camera';
                const hc = !!(this.roster[this.myId()] || {}).hostCamOff;
                const blocked = (!this.videoAllowed() && !this.camOn) || hc;
                if (hc) cam.querySelector('.lbl-text').textContent = 'Off by host';
                cam.disabled = blocked;
                cam.title = blocked ? 'All ' + MAX_VIDEO + ' camera spots are taken' : (this.camOn ? 'Turn camera off' : 'Turn camera on');
            }
            const unlock = this.el('callUnlock');
            if (unlock) unlock.classList.toggle('hidden', !(this.joined && this.soundBlocked));
            const note = this.el('callNote');
            if (note) {
                note.textContent = !this.videoAllowed()
                    ? 'All ' + MAX_VIDEO + ' camera spots are taken. You can still talk and listen.'
                    : 'Camera spots: ' + this.seatsTaken() + ' of ' + MAX_VIDEO + ' in use. Headphones give the cleanest sound.';
            }
            if (this.joined) this.renderTiles();
        },

        renderTiles() {
            const wrap = this.el('callTiles');
            if (!wrap) return;
            const ids = Object.keys(this.roster).sort((a, b) => {
                if (a === this.myId()) return -1;
                if (b === this.myId()) return 1;
                return (this.roster[a].joinedAt - this.roster[b].joinedAt);
            });
            wrap.dataset.n = ids.length;
            // remove tiles for people who left
            Object.keys(this.tiles).forEach(id => {
                if (!this.roster[id]) { this.tiles[id].el.remove(); delete this.tiles[id]; }
            });

            ids.forEach(id => {
                const r = this.roster[id];
                const mine = id === this.myId();
                let t = this.tiles[id];
                if (!t) {
                    const el = document.createElement('div');
                    el.className = 'call-tile';
                    el.dataset.id = id;
                    el.innerHTML = '<div class="tile-media"><span class="tile-avatar"></span></div>' +
                        '<div class="tile-bar"><span class="tile-name"></span><span class="tile-mic"></span></div>';
                    wrap.appendChild(el);
                    t = this.tiles[id] = { el, videoEl: null, stream: null };
                }
                const el = t.el;
                const nameEl = el.querySelector('.tile-name');
                const name = (r.name || 'Guest') + (mine ? ' (you)' : '');
                if (nameEl.textContent !== name) nameEl.textContent = name;
                el.querySelector('.tile-avatar').textContent = (r.name || '?').trim().charAt(0).toUpperCase();

                // connection status for other people
                const peerObj = this.peers[id];
                const st = mine ? 'connected' : (peerObj ? peerObj.pc.connectionState : 'connecting');
                const label = (st === 'connected') ? '' : (st === 'failed' || st === 'closed') ? "can't connect" : 'connecting...';
                el.dataset.state = label ? 'pending' : 'ok';
                let statEl = el.querySelector('.tile-status');
                if (label) {
                    if (!statEl) { statEl = document.createElement('div'); statEl.className = 'tile-status'; el.querySelector('.tile-bar').after(statEl); }
                    statEl.textContent = label;
                } else if (statEl) { statEl.remove(); }

                const muted = mine ? this.muted : (r.muted || r.hostMuted);
                el.classList.toggle('is-muted', !!muted);
                el.classList.toggle('host-muted', !!r.hostMuted);
                // host-only moderation buttons on other people's tiles
                let mod = el.querySelector('.tile-mod');
                if (app.isHost && !mine) {
                    if (!mod) {
                        mod = document.createElement('div'); mod.className = 'tile-mod';
                        mod.innerHTML = '<button type="button" class="tile-mod-btn" data-act="mute"></button><button type="button" class="tile-mod-btn" data-act="cam"></button><button type="button" class="tile-mod-btn" data-act="remove"></button>';
                        mod.addEventListener('click', ev => {
                            const b = ev.target.closest('button'); if (!b) return; ev.stopPropagation();
                            const act = b.dataset.act, who = el.dataset.id;
                            if (act === 'mute') this.hostToggleMute(who); else if (act === 'cam') this.hostToggleCam(who); else if (act === 'remove') this.hostRemove(who);
                            b.blur();
                        });
                        el.appendChild(mod);
                    }
                    const nm = r.name || 'this person';
                    const [bm, bc, br] = mod.querySelectorAll('button');
                    bm.innerHTML = MIC_OFF_SVG; bm.classList.toggle('on', !!r.hostMuted);
                    bm.title = r.hostMuted ? 'Let ' + nm + ' unmute again' : 'Mute ' + nm + ' (they cannot unmute until you allow it)';
                    bc.innerHTML = CAM_OFF_SVG; bc.classList.toggle('on', !!r.hostCamOff);
                    bc.title = r.hostCamOff ? 'Allow ' + nm + "'s camera again" : 'Turn off ' + nm + "'s camera";
                    br.innerHTML = REMOVE_SVG; br.title = 'Remove ' + nm + ' from the call';
                } else if (mod) { mod.remove(); }
                el.querySelector('.tile-mic').innerHTML = muted ? MIC_OFF_SVG : MIC_ON_SVG;

                // video
                const stream = mine ? (this.camOn ? this.camStream : null)
                                    : (r.cam && !r.hostCamOff && this.peers[id] ? this.peers[id].videoStream : null);
                const media = el.querySelector('.tile-media');
                if (stream) {
                    if (!t.videoEl) {
                        const v = document.createElement('video');
                        v.autoplay = true; v.muted = true; v.playsInline = true;
                        media.prepend(v);
                        t.videoEl = v;
                    }
                    if (t.stream !== stream) { t.videoEl.srcObject = stream; t.stream = stream; t.videoEl.play().catch(() => {}); }
                    if (mine) t.videoEl.classList.add('mirror');
                    el.classList.add('has-video');
                } else {
                    if (t.videoEl) { t.videoEl.srcObject = null; t.videoEl.remove(); t.videoEl = null; t.stream = null; }
                    el.classList.remove('has-video');
                }
                // keep DOM order = sorted order
                wrap.appendChild(el);
            });
        }
    };

    const MIC_ON_SVG = '<svg class="i i-sm" viewBox="0 0 24 24"><rect x="9" y="3" width="6" height="11" rx="3"/><path d="M5 11a7 7 0 0 0 14 0M12 18v3"/></svg>';
    const CAM_OFF_SVG = '<svg class="i i-sm" viewBox="0 0 24 24"><path d="M3 3l18 18M2 8v8a2 2 0 0 0 2 2h9M16 10.5l5-3v9M13 6H4.5"/></svg>';
    const REMOVE_SVG = '<svg class="i i-sm" viewBox="0 0 24 24"><path d="M18 6 6 18M6 6l12 12"/></svg>';
    const MIC_OFF_SVG = '<svg class="i i-sm" viewBox="0 0 24 24"><path d="M3 3l18 18M9 9v2a3 3 0 0 0 5.1 2.1M15 9.3V6a3 3 0 0 0-5.7-1.3M5 11a7 7 0 0 0 11.2 5.6M19 11a7 7 0 0 1-.6 2.8M12 18v3"/></svg>';

    // Best-effort goodbye when the tab closes (the heartbeat timeout covers the rest)
    window.addEventListener('pagehide', () => {
        if (V.joined && app.db && app.sessionId && V.myId()) {
            try { V.sessionRef().collection('voice').doc(V.myId()).delete(); } catch (e) {}
        }
    });

    app.voice = V;
})();
