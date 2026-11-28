const fs = require('fs');
const path = require('path');

class OpenWaGateway {
  constructor(options = {}) {
    this.authDir = options.authDir || path.join(__dirname, 'wa-session', 'default');
    this.getSettings = options.getSettings || (() => ({}));
    this.onLog = options.onLog || (() => {});
    this.onLogAck = options.onLogAck || (() => {});
    this.onStatusChange = options.onStatusChange || (() => {});
    this.onIncomingMessage = options.onIncomingMessage || (async () => null);
    this.onSessionUpdate = options.onSessionUpdate || (() => {});

    this.status = 'disconnected'; // disconnected | connecting | qr_ready | ready
    this.qrDataUrl = '';
    this.pairingCode = '';
    this.lastError = '';
    this.connectedPhone = '';
    this.connectedName = '';
    this.sock = null;
    this.reconnectTimer = null;
    this._connectingPromise = null;
    this._reconnectAttempts = 0;
    this._snapshotTimer = null;
    this.broadcastRunning = false;
    this.broadcastProgress = { sent: 0, failed: 0, total: 0, active: false };
    this._handledMsgIds = new Set();
    this._sentMessages = new Map();
    this._pendingAcks = new Map();
    this.lastWaDebugLog = '';
    this.reachoutRestriction = null;
  }

  exportSessionSnapshot() {
    try {
      if (!fs.existsSync(this.authDir)) return null;
      const entries = fs.readdirSync(this.authDir);
      if (!entries.includes('creds.json')) return null;
      const files = {};
      for (const name of entries) {
        const fp = path.join(this.authDir, name);
        try {
          const st = fs.statSync(fp);
          if (st.isFile() && st.size <= 262144) {
            files[name] = fs.readFileSync(fp, 'utf8');
          }
        } catch {}
      }
      return { updatedAt: Date.now(), files };
    } catch {
      return null;
    }
  }

  restoreSessionSnapshot(snapshot) {
    try {
      if (!snapshot || !snapshot.files || !snapshot.files['creds.json']) return false;
      fs.mkdirSync(this.authDir, { recursive: true });
      for (const [name, content] of Object.entries(snapshot.files)) {
        const safeName = path.basename(name);
        if (!safeName || typeof content !== 'string') continue;
        const fp = path.join(this.authDir, safeName);
        if (!fs.existsSync(fp)) {
          fs.writeFileSync(fp, content, 'utf8');
        }
      }
      return this.hasSavedSession();
    } catch {
      return false;
    }
  }

  _scheduleSessionBackup() {
    clearTimeout(this._snapshotTimer);
    this._snapshotTimer = setTimeout(() => {
      const snap = this.exportSessionSnapshot();
      if (snap) this.onSessionUpdate(snap);
    }, 1500);
  }

  normalizePhone(raw) {
    const digits = String(raw || '').replace(/\D/g, '');
    if (!digits) return '';
    if (digits.length === 10 && /^[6-9]/.test(digits)) return '91' + digits;
    if (digits.length === 12 && digits.startsWith('91')) return digits;
    if (digits.length >= 10 && digits.length <= 15) return digits;
    return '';
  }

  toWaJid(raw) {
    const str = String(raw || '').trim();
    if (str.includes('@')) {
      return str.replace(/@c\.us$/, '@s.whatsapp.net');
    }
    const norm = this.normalizePhone(str);
    return norm ? `${norm}@s.whatsapp.net` : '';
  }

  toOpenWaChatId(raw) {
    const str = String(raw || '').trim();
    if (str.includes('@')) return str.replace(/@s\.whatsapp\.net$/, '@c.us');
    const norm = this.normalizePhone(str);
    return norm ? `${norm}@c.us` : '';
  }

  getPublicState() {
    const s = this.getSettings() || {};
    return {
      status: this.status,
      mode: s.mode || 'builtin',
      qrDataUrl: this.status === 'qr_ready' ? this.qrDataUrl : '',
      pairingCode: this.pairingCode || '',
      lastError: this.lastError || '',
      connectedPhone: this.connectedPhone || '',
      connectedName: this.connectedName || '',
      lastWaDebugLog: this.lastWaDebugLog || '',
      reachoutRestriction: this.reachoutRestriction || null,
      broadcastProgress: this.broadcastProgress
    };
  }

  _setStatus(next) {
    this.status = next;
    this.onStatusChange(this.getPublicState());
  }

  hasSavedSession() {
    try {
      return fs.existsSync(path.join(this.authDir, 'creds.json'));
    } catch {
      return false;
    }
  }

  async openWaRequest(method, apiPath, body = null) {
    const s = this.getSettings() || {};
    const base = String(s.openwaUrl || '').replace(/\/+$/, '');
    if (!base) throw new Error('OpenWA Server URL set karein (e.g. http://127.0.0.1:2785)');
    const url = `${base}/api${apiPath.startsWith('/') ? apiPath : '/' + apiPath}`;
    const headers = { 'Content-Type': 'application/json' };
    if (s.openwaApiKey) headers['X-API-Key'] = s.openwaApiKey;
    const ctrl = new AbortController();
    const tid = setTimeout(() => ctrl.abort(), 12000);
    try {
      const resp = await fetch(url, {
        method,
        headers,
        body: body ? JSON.stringify(body) : undefined,
        signal: ctrl.signal
      });
      const text = await resp.text();
      let data = {};
      try { data = text ? JSON.parse(text) : {}; } catch { data = { raw: text }; }
      if (!resp.ok) {
        throw new Error(data.message || data.error || `OpenWA HTTP ${resp.status}`);
      }
      return data;
    } finally {
      clearTimeout(tid);
    }
  }

  async connect(opts = {}) {
    const s = this.getSettings() || {};
    const mode = opts.mode || s.mode || 'builtin';
    this.lastError = '';
    this.pairingCode = '';

    if (mode === 'openwa-http') {
      this._setStatus('connecting');
      const sid = String(opts.openwaSessionId || s.openwaSessionId || 'chatkaro').trim();
      try {
        try {
          await this.openWaRequest('POST', '/sessions', { name: sid, engine: 'baileys' });
        } catch {}
        await this.openWaRequest('POST', `/sessions/${encodeURIComponent(sid)}/start`, {});
        const info = await this.openWaRequest('GET', `/sessions/${encodeURIComponent(sid)}`).catch(() => ({}));
        if (info.status === 'ready' || info.status === 'connected') {
          this.connectedPhone = info.phone || info.me?.phone || sid;
          this.connectedName = info.pushName || 'OpenWA Connected';
          this.qrDataUrl = '';
          this._setStatus('ready');
          return this.getPublicState();
        }
        if (opts.pairingPhone) {
          const pNorm = this.normalizePhone(opts.pairingPhone);
          const pr = await this.openWaRequest('POST', `/sessions/${encodeURIComponent(sid)}/request-pairing-code`, { phoneNumber: pNorm });
          this.pairingCode = pr.code || pr.pairingCode || '';
          this._setStatus('qr_ready');
          return this.getPublicState();
        }
        const qrRes = await this.openWaRequest('GET', `/sessions/${encodeURIComponent(sid)}/qr`).catch(() => ({}));
        if (qrRes.qr || qrRes.qrCode || qrRes.dataUrl) {
          const rawQr = qrRes.dataUrl || qrRes.qrCode || qrRes.qr;
          if (String(rawQr).startsWith('data:image')) this.qrDataUrl = rawQr;
          else {
            const QRCode = (await import('qrcode')).default;
            this.qrDataUrl = await QRCode.toDataURL(String(rawQr), { width: 260, margin: 1 });
          }
          this._setStatus('qr_ready');
        }
        return this.getPublicState();
      } catch (err) {
        this.lastError = err.message;
        this._setStatus('disconnected');
        throw err;
      }
    }

    // Mode: Built-In OpenWA Baileys Engine (Runs directly inside Chatkaro on PC & Render!)
    if (this.reconnectTimer) { clearTimeout(this.reconnectTimer); this.reconnectTimer = null; }
    if (this._connectingPromise && !opts.forceRestart) {
      return this._connectingPromise;
    }
    if (this.sock && (this.status === 'ready' || this.status === 'connecting') && !opts.forceRestart) {
      return this.getPublicState();
    }

    const startBuiltin = async () => {
      try {
        if (this.sock) {
          const oldSock = this.sock;
          this.sock = null;
          try {
            oldSock.ev.removeAllListeners('connection.update');
            oldSock.ev.removeAllListeners('creds.update');
            oldSock.ev.removeAllListeners('messages.upsert');
            oldSock.ev.removeAllListeners('messages.update');
            oldSock.ev.removeAllListeners('message-receipt.update');
          } catch {}
          try { oldSock.end(undefined); } catch {}
        }
        this._setStatus('connecting');
        fs.mkdirSync(this.authDir, { recursive: true });

        const baileys = await import('@whiskeysockets/baileys');
        const QRCode = (await import('qrcode')).default;
        const makeWASocket = baileys.makeWASocket || baileys.default;
        const {
          useMultiFileAuthState,
          makeCacheableSignalKeyStore,
          DisconnectReason,
          fetchLatestBaileysVersion
        } = baileys;

        const { state, saveCreds } = await useMultiFileAuthState(this.authDir);
        let version;
        try {
          const v = await fetchLatestBaileysVersion();
          version = v.version;
        } catch {}

        const recordDebug = (lvl, args) => {
          try {
            const msg = args.map((a) => (typeof a === 'string' ? a : a?.message || JSON.stringify(a))).join(' ').slice(0, 180);
            if (msg) this.lastWaDebugLog = `[${lvl}] ${msg}`;
          } catch {}
        };
        const silentLogger = {
          level: 'warn',
          trace() {}, debug() {}, info() {},
          warn(...a) { recordDebug('warn', a); },
          error(...a) { recordDebug('error', a); },
          fatal(...a) { recordDebug('fatal', a); },
          child() { return silentLogger; }
        };

        const cachedKeys = typeof makeCacheableSignalKeyStore === 'function'
          ? makeCacheableSignalKeyStore(state.keys, silentLogger)
          : state.keys;

        const sock = makeWASocket({
          ...(version ? { version } : {}),
          auth: { creds: state.creds, keys: cachedKeys },
          logger: silentLogger,
          browser: ['Ubuntu', 'Chrome', '126.0.0'],
          printQRInTerminal: false,
          syncFullHistory: false,
          markOnlineOnConnect: true,
          emitOwnEvents: true,
          connectTimeoutMs: 60000,
          defaultQueryTimeoutMs: 60000,
          keepAliveIntervalMs: 25000,
          retryRequestDelayMs: 500,
          getMessage: async (key) => {
            const stored = key?.id ? this._sentMessages.get(key.id) : null;
            return stored?.message || undefined;
          }
        });
        this.sock = sock;

        sock.ev.on('creds.update', async () => {
          try { await saveCreds(); } catch {}
          this._scheduleSessionBackup();
        });

        sock.ev.on('messages.update', (updates) => {
          if (this.sock !== sock || !Array.isArray(updates)) return;
          for (const u of updates) {
            const id = u?.key?.id;
            const st = u?.update?.status;
            const params = u?.update?.messageStubParameters;
            if (!id || st === undefined) continue;
            // Baileys WAMessageStatus: 0=ERROR, 1=PENDING, 2=SERVER_ACK, 3=DELIVERY_ACK, 4=READ, 5=PLAYED
            const isErr = st === 0 || st === 'ERROR';
            const ackStatus = isErr ? 'error' : st === 2 ? 'server_ack' : st === 3 ? 'delivered' : st >= 4 ? 'read' : 'pending';
            let errorReason = '';
            if (isErr) {
              const codeStr = Array.isArray(params) ? String(params[0] || '') : '';
              errorReason = codeStr === '463'
                ? 'WhatsApp 463: Is account par naye numbers ko message bhejne ki temporary restriction hai (ya receiver ne pehle msg nahi kiya). Established chats chalte rahenge.'
                : (codeStr ? `WhatsApp Server Rejected (Error ${codeStr})` : 'WhatsApp server ne message reject kiya.');
            }
            this._pendingAcks.set(id, { ackStatus, errorReason, at: Date.now() });
            if (this._pendingAcks.size > 400) {
              const firstId = this._pendingAcks.keys().next().value;
              this._pendingAcks.delete(firstId);
            }
            this.onLogAck({ messageId: id, ackStatus, statusCode: st, error: errorReason });
          }
        });

        sock.ev.on('message-receipt.update', (receipts) => {
          if (this.sock !== sock || !Array.isArray(receipts)) return;
          for (const r of receipts) {
            const id = r?.key?.id;
            if (!id) continue;
            const ackStatus = r?.receipt?.readTimestamp ? 'read' : r?.receipt?.receiptTimestamp ? 'delivered' : '';
            if (ackStatus) {
              this._pendingAcks.set(id, { ackStatus, errorReason: '', at: Date.now() });
              this.onLogAck({ messageId: id, ackStatus });
            }
          }
        });

        sock.ev.on('connection.update', async (update) => {
          if (this.sock !== sock) return; // Ignore events from superseded socket
          const { connection, lastDisconnect, qr, reachoutTimeLock } = update;
          if (reachoutTimeLock) {
            this.reachoutRestriction = reachoutTimeLock.isActive ? reachoutTimeLock : null;
            this._setStatus(this.status);
          }
          if (qr) {
            try {
              this.qrDataUrl = await QRCode.toDataURL(qr, { width: 260, margin: 1 });
              this._setStatus('qr_ready');
            } catch {}
          }
          if (connection === 'open') {
            this.qrDataUrl = '';
            this.pairingCode = '';
            this.lastError = '';
            this._reconnectAttempts = 0;
            const rawId = sock.user?.id || '';
            this.connectedPhone = rawId.split(':')[0].split('@')[0];
            this.connectedName = sock.user?.name || 'Chatkaro WhatsApp';
            this._setStatus('ready');
            this._scheduleSessionBackup();
          }
          if (connection === 'close') {
            const code = lastDisconnect?.error?.output?.statusCode;
            const loggedOut = code === DisconnectReason.loggedOut || code === 401;
            const restartReq = code === DisconnectReason.restartRequired || code === 515;
            const replaced = code === DisconnectReason.connectionReplaced || code === 440;
            this.sock = null;
            if (loggedOut) {
              this.qrDataUrl = '';
              this.pairingCode = '';
              this.connectedPhone = '';
              this.lastError = 'WhatsApp phone se unlink hua hai. Dobara QR scan karein.';
              try { fs.rmSync(this.authDir, { recursive: true, force: true }); } catch {}
              this.onSessionUpdate(null);
              this._setStatus('disconnected');
            } else {
              this._reconnectAttempts += 1;
              const waitMs = restartReq ? 600 : replaced ? 5000 : Math.min(15000, 2000 * this._reconnectAttempts);
              this.lastError = restartReq ? '' : (replaced ? 'WhatsApp connection re-sync ho raha hai...' : (lastDisconnect?.error?.message || 'Auto-reconnecting...'));
              this._setStatus('connecting');
              if (!this.reconnectTimer) {
                this.reconnectTimer = setTimeout(() => {
                  this.reconnectTimer = null;
                  this.connect({ mode: 'builtin', forceRestart: true }).catch(() => {});
                }, waitMs);
              }
            }
          }
        });

        sock.ev.on('messages.upsert', async ({ messages, type }) => {
          if (type !== 'notify' || !Array.isArray(messages)) return;
          for (const msg of messages) {
            try {
              const key = msg?.key;
              if (!key || key.fromMe) continue;
              const jid = key.remoteJid || '';
              if (!jid || jid.endsWith('@g.us') || jid.endsWith('@newsletter') || jid === 'status@broadcast') continue;
              if (this._handledMsgIds.has(key.id)) continue;
              this._handledMsgIds.add(key.id);
              if (this._handledMsgIds.size > 500) {
                const first = this._handledMsgIds.values().next().value;
                this._handledMsgIds.delete(first);
              }
              const m = msg.message || {};
              const text = (
                m.conversation ||
                m.extendedTextMessage?.text ||
                m.imageMessage?.caption ||
                m.videoMessage?.caption ||
                ''
              ).trim();
              if (!text) continue;
              const fromPhone = jid.split('@')[0].split(':')[0];
              const replyText = await this.onIncomingMessage({
                fromPhone,
                fromJid: jid,
                senderName: msg.pushName || fromPhone,
                text
              });
              if (replyText) {
                try { await sock.sendPresenceUpdate('composing', jid); } catch {}
                await new Promise((r) => setTimeout(r, 700));
                await this.sendText(jid, replyText, { type: 'ai-reply', toName: msg.pushName || fromPhone });
              }
            } catch {}
          }
        });

        if (opts.pairingPhone) {
          const cleanPair = this.normalizePhone(opts.pairingPhone);
          if (cleanPair && typeof sock.requestPairingCode === 'function' && !state.creds?.registered) {
            setTimeout(async () => {
              try {
                const code = await sock.requestPairingCode(cleanPair);
                this.pairingCode = code;
                this._setStatus('qr_ready');
              } catch (err) {
                this.lastError = 'Pairing code error: ' + err.message;
                this._setStatus('qr_ready');
              }
            }, 1800);
          }
        }

        return this.getPublicState();
      } catch (err) {
        this.lastError = err.message;
        this._setStatus('disconnected');
        throw err;
      } finally {
        this._connectingPromise = null;
      }
    };

    this._connectingPromise = startBuiltin();
    return this._connectingPromise;
  }

  async disconnect() {
    if (this.reconnectTimer) { clearTimeout(this.reconnectTimer); this.reconnectTimer = null; }
    clearTimeout(this._snapshotTimer);
    const s = this.getSettings() || {};
    if (s.mode === 'openwa-http' && s.openwaUrl) {
      const sid = s.openwaSessionId || 'chatkaro';
      await this.openWaRequest('POST', `/sessions/${encodeURIComponent(sid)}/logout`, {}).catch(() => {});
    }
    if (this.sock) {
      const oldSock = this.sock;
      this.sock = null;
      try {
        oldSock.ev.removeAllListeners('connection.update');
        oldSock.ev.removeAllListeners('creds.update');
        oldSock.ev.removeAllListeners('messages.upsert');
      } catch {}
      try { await oldSock.logout(); } catch {}
      try { oldSock.end(undefined); } catch {}
    }
    try { fs.rmSync(this.authDir, { recursive: true, force: true }); } catch {}
    this.onSessionUpdate(null);
    this.qrDataUrl = '';
    this.pairingCode = '';
    this.connectedPhone = '';
    this.connectedName = '';
    this._setStatus('disconnected');
    return this.getPublicState();
  }

  async sendText(phoneOrJid, text, meta = {}) {
    const s = this.getSettings() || {};
    const mode = s.mode || 'builtin';
    const cleanText = String(text || '').trim();
    const normPhone = this.normalizePhone(phoneOrJid) || String(phoneOrJid || '').split('@')[0];
    const logBase = {
      id: 'wa-' + Date.now() + '-' + Math.floor(Math.random() * 900 + 100),
      toPhone: normPhone,
      toName: String(meta.toName || normPhone || 'Guest').trim(),
      type: String(meta.type || 'custom').trim(),
      textPreview: cleanText.slice(0, 220),
      at: Date.now()
    };

    try {
      if (!cleanText) throw new Error('Message text empty');
      if (mode === 'openwa-http') {
        const sid = s.openwaSessionId || 'chatkaro';
        const chatId = this.toOpenWaChatId(phoneOrJid);
        if (!chatId) throw new Error('Invalid recipient phone');
        await this.openWaRequest('POST', `/sessions/${encodeURIComponent(sid)}/messages/send-text`, { chatId, text: cleanText });
      } else {
        // Wait up to 8s if socket is mid-reconnect (e.g. brief 515 stream restart)
        let waited = 0;
        while ((!this.sock || this.status !== 'ready') && waited < 8000) {
          if (this.status === 'disconnected' && !this.hasSavedSession()) break;
          await new Promise((r) => setTimeout(r, 250));
          waited += 250;
        }
        if (!this.sock || this.status !== 'ready') {
          throw new Error('WhatsApp connected nahi hai (Admin -> OpenWA WA me QR scan karein).');
        }
        let jid = this.toWaJid(phoneOrJid);
        if (!jid) throw new Error('Invalid recipient phone');
        if (!jid.includes('@lid') && typeof this.sock.onWhatsApp === 'function') {
          const check = await this.sock.onWhatsApp('+' + normPhone).catch(() => undefined);
          if (Array.isArray(check)) {
            if (check.length === 0 || check[0]?.exists === false) {
              throw new Error(`Number +${normPhone} WhatsApp par registered nahi hai!`);
            }
            if (check[0]?.jid) jid = check[0].jid;
          }
        }
        let sentMsg = null;
        try {
          if (typeof this.sock.assertSessions === 'function') {
            await this.sock.assertSessions([jid], false).catch(() => {});
          }
          sentMsg = await this.sock.sendMessage(jid, { text: cleanText });
        } catch (sendErr) {
          await new Promise((r) => setTimeout(r, 800));
          if (!this.sock || this.status !== 'ready') throw sendErr;
          sentMsg = await this.sock.sendMessage(jid, { text: cleanText });
        }
        if (!sentMsg || !sentMsg.key?.id) {
          throw new Error('WhatsApp server ne message ID return nahi kiya — dobara try karein.');
        }
        this._sentMessages.set(sentMsg.key.id, sentMsg);
        if (this._sentMessages.size > 500) {
          const firstKey = this._sentMessages.keys().next().value;
          this._sentMessages.delete(firstKey);
        }
        // Wait briefly (up to 900ms) for instant server NACK (e.g. error 463 / 479) or delivery ACK
        for (let w = 0; w < 900; w += 150) {
          const earlyAck = this._pendingAcks.get(sentMsg.key.id);
          if (earlyAck?.ackStatus === 'error' || earlyAck?.ackStatus === 'delivered' || earlyAck?.ackStatus === 'read') break;
          await new Promise((r) => setTimeout(r, 150));
        }
        const ackInfo = this._pendingAcks.get(sentMsg.key.id);
        if (ackInfo?.ackStatus === 'error') {
          const entry = {
            ...logBase,
            messageId: sentMsg.key.id,
            ackStatus: 'error',
            resolvedJid: jid,
            status: 'failed',
            error: ackInfo.errorReason || 'WhatsApp server rejected message.'
          };
          this.onLog(entry);
          return { ok: false, error: entry.error, entry };
        }
        const entry = {
          ...logBase,
          messageId: sentMsg.key.id,
          ackStatus: ackInfo?.ackStatus || 'server_ack',
          resolvedJid: jid,
          status: 'sent',
          error: ''
        };
        this.onLog(entry);
        return { ok: true, entry };
      }
      const entry = { ...logBase, ackStatus: 'server_ack', status: 'sent', error: '' };
      this.onLog(entry);
      return { ok: true, entry };
    } catch (err) {
      const entry = { ...logBase, status: 'failed', error: err.message };
      this.onLog(entry);
      return { ok: false, error: err.message, entry };
    }
  }

  async sendBroadcast(recipients = [], text, type = 'broadcast', delayMs = 1500) {
    const unique = [];
    const seen = new Set();
    for (const r of recipients) {
      const p = this.normalizePhone(typeof r === 'string' ? r : r.phone);
      if (!p || seen.has(p)) continue;
      seen.add(p);
      unique.push({ phone: p, name: (typeof r === 'object' && r.name) || p });
    }
    this.broadcastProgress = { sent: 0, failed: 0, total: unique.length, active: true };
    this.onStatusChange(this.getPublicState());

    (async () => {
      for (let i = 0; i < unique.length; i++) {
        const u = unique[i];
        const res = await this.sendText(u.phone, text, { type, toName: u.name });
        if (res.ok) this.broadcastProgress.sent++;
        else this.broadcastProgress.failed++;
        if (i < unique.length - 1) {
          await new Promise((r) => setTimeout(r, delayMs));
        }
      }
      this.broadcastProgress.active = false;
      this.onStatusChange(this.getPublicState());
    })();

    return { ok: true, queued: unique.length };
  }
}

module.exports = { OpenWaGateway };
