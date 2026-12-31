/* NTFY-CF — an ntfy-compatible push relay on Cloudflare Workers.
 * Copyright (C) 2026 SoleDream <cncnjian@hotmail.com>
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * One Worker at the edge (global anycast) + one Durable Object per topic
 * (SQLite-backed, WebSocket hibernation). Android subscribes over a
 * hibernating WebSocket (instant delivery in the official app); iOS is
 * woken through the ntfy.sh upstream with a poll_request that carries
 * only the SHA-256 of the topic URL and the message id — the message
 * content stays here and the app fetches it from this server.
 *
 * Admin settings live at /admin (first visit sets the admin password):
 * access/agent tokens (stored hashed), anti-abuse limits, iOS wake
 * toggle, publish pause switch, blocked topics and daily counters.
 * Environment secrets keep working alongside admin-set values, so an
 * existing deployment can migrate without downtime:
 *   ACCESS_TOKEN / AGENT_TOKEN+AGENT_TOPIC  publish/subscribe tokens
 *   ADMIN_TOKEN   bearer token for the admin API (alternative to login)
 *   UPSTREAM_BASE_URL  iOS wake upstream, default https://ntfy.sh
 *   UPSTREAM_ACCESS_TOKEN (secret, optional) bearer token for upstream
 *   SITE_NAME / MESSAGE_TTL_HOURS / MAX_MESSAGES / MIN_TOPIC_LENGTH
 */

const TOPIC_RE = /^[-_A-Za-z0-9]{1,64}$/;
const RESERVED = new Set([
  'v1', 'app', 'static', 'docs', 'health', 'favicon.ico', 'robots.txt',
  'admin',
]);
const MAX_BODY_BYTES = 4096;
const KEEPALIVE_MS = 45_000;
const UPSTREAM_MIN_INTERVAL_MS = 60_000;
const TOPIC_PUBLISH_PER_MIN = 60;
const MAX_SUBSCRIBERS_PER_TOPIC = 100;
const MAX_TOPICS_PER_SUBSCRIPTION = 20;

const enc = new TextEncoder();

/* ---------------- pure helpers (unit-tested) ---------------- */

export function validTopic(topic) {
  return typeof topic === 'string' && TOPIC_RE.test(topic) &&
    !RESERVED.has(topic.toLowerCase());
}

export function parsePriority(value) {
  if (value == null || value === '') return undefined;
  const named = { min: 1, low: 2, default: 3, high: 4, max: 5, urgent: 5 };
  const s = String(value).trim().toLowerCase();
  if (s in named) return named[s];
  const n = Number(s);
  if (Number.isInteger(n) && n >= 1 && n <= 5) return n;
  return undefined;
}

export function parseDurationMs(value) {
  if (value == null) return null;
  const s = String(value).trim().toLowerCase();
  const m = s.match(/^(\d+(?:\.\d+)?)\s*(s|sec|secs|m|min|mins|h|hr|hrs|d|day|days)?$/);
  if (!m) return null;
  const mult = { s: 1e3, sec: 1e3, secs: 1e3, m: 6e4, min: 6e4, mins: 6e4,
    h: 36e5, hr: 36e5, hrs: 36e5, d: 864e5, day: 864e5, days: 864e5 };
  return Math.round(parseFloat(m[1]) * (mult[m[2] || 's']));
}

/* Delay header: duration ("30m"), unix timestamp, or ISO date.
   Returns deliver-at epoch ms, or null for immediate/invalid. */
export function parseDelay(value, nowMs) {
  if (value == null || value === '') return null;
  const s = String(value).trim();
  let at = null;
  if (/^\d{10,13}$/.test(s)) {
    at = Number(s) * (s.length <= 10 ? 1000 : 1);
  } else if (/^\d/.test(s) && /[a-z]$/i.test(s)) {
    const d = parseDurationMs(s);
    if (d != null) at = nowMs + d;
  } else {
    const t = Date.parse(s);
    if (!Number.isNaN(t)) at = t;
  }
  if (at == null) return null;
  const delta = at - nowMs;
  if (delta <= 1000) return null; // immediate
  if (delta > 3 * 864e5) return null; // beyond max delay: reject upstream
  return at;
}

export function delayTooLong(value, nowMs) {
  if (value == null || value === '') return false;
  const s = String(value).trim();
  let at = null;
  if (/^\d{10,13}$/.test(s)) at = Number(s) * (s.length <= 10 ? 1000 : 1);
  else if (/^\d/.test(s) && /[a-z]$/i.test(s)) {
    const d = parseDurationMs(s);
    if (d != null) at = nowMs + d;
  } else {
    const t = Date.parse(s);
    if (!Number.isNaN(t)) at = t;
  }
  return at != null && at - nowMs > 3 * 864e5;
}

/* ntfy Actions header: "view, Label, https://…; http, Label, https://…, method=POST, body=…"
   Basic parser: semicolon separates actions, commas separate fields,
   key=value pairs after the URL become options. */
export function parseActions(value) {
  if (!value) return undefined;
  const out = [];
  for (const part of String(value).split(';')) {
    const fields = part.split(',').map((f) => f.trim()).filter(Boolean);
    if (fields.length < 3) continue;
    const [action, label, url, ...rest] = fields;
    if (!['view', 'http', 'broadcast'].includes(action)) continue;
    const a = { action, label, url };
    for (const kv of rest) {
      const i = kv.indexOf('=');
      if (i > 0) a[kv.slice(0, i).trim()] = kv.slice(i + 1).trim();
    }
    if (a.clear != null) a.clear = a.clear === 'true';
    out.push(a);
    if (out.length >= 3) break;
  }
  return out.length ? out : undefined;
}

/* RFC 2047 encoded-words: HTTP headers are ASCII-only, so publishers
   (e.g. mail clients) send non-ASCII titles as =?UTF-8?B?…?= like they
   would to ntfy.sh, which decodes them. Decode B and Q encodings. */
export function decodeEncodedWords(value) {
  if (!value || !String(value).includes('=?')) return value;
  return String(value).replace(
    /=\?([^?]+)\?([BbQq])\?([^?]*)\?=/g,
    (whole, charset, encoding, text) => {
      try {
        let bytes;
        if (encoding.toLowerCase() === 'b') {
          const bin = atob(text);
          bytes = Uint8Array.from(bin, (c) => c.charCodeAt(0));
        } else {
          const qp = text.replace(/_/g, ' ');
          const arr = [];
          for (let i = 0; i < qp.length; i++) {
            if (qp[i] === '=' && /^[0-9A-Fa-f]{2}$/.test(qp.slice(i + 1, i + 3))) {
              arr.push(parseInt(qp.slice(i + 1, i + 3), 16));
              i += 2;
            } else arr.push(qp.charCodeAt(i) & 0xff);
          }
          bytes = new Uint8Array(arr);
        }
        return new TextDecoder(charset).decode(bytes);
      } catch { return whole; }
    });
}

export function parseTags(value) {
  if (!value) return undefined;
  const tags = (Array.isArray(value) ? value : String(value).split(','))
    .map((t) => String(t).trim()).filter(Boolean).slice(0, 10);
  return tags.length ? tags : undefined;
}

/* since= all | latest | none | duration | unix ts | message id */
export function filterSince(messages, since, nowMs) {
  if (since == null || since === '' || since === 'all') return messages;
  if (since === 'none') return [];
  if (since === 'latest') return messages.slice(-1);
  if (/^\d{10,13}$/.test(since)) {
    const ts = Number(since) * (since.length <= 10 ? 1000 : 1);
    return messages.filter((m) => m.time * 1000 > ts);
  }
  const dur = parseDurationMs(since);
  if (dur != null && /[a-z]$/i.test(since)) {
    return messages.filter((m) => m.time * 1000 >= nowMs - dur);
  }
  const idx = messages.findIndex((m) => m.id === since);
  if (idx >= 0) return messages.slice(idx + 1);
  return messages; // unknown id: replay cache, like upstream
}

export function matchesFilters(msg, filters) {
  if (!filters) return true;
  if (filters.id && msg.id !== filters.id) return false;
  if (filters.message && msg.message !== filters.message) return false;
  if (filters.title && msg.title !== filters.title) return false;
  if (filters.priority && filters.priority.length &&
      !filters.priority.includes(msg.priority || 3)) return false;
  if (filters.tags && filters.tags.length) {
    const have = new Set(msg.tags || []);
    if (!filters.tags.every((t) => have.has(t))) return false;
  }
  return true;
}

export async function upstreamTopicHash(topicUrl) {
  const digest = await crypto.subtle.digest('SHA-256', enc.encode(topicUrl));
  return [...new Uint8Array(digest)]
    .map((b) => b.toString(16).padStart(2, '0')).join('');
}

/* ---------------- admin settings ---------------- */

export const DEFAULT_PARAMS = {
  minTopicLength: 12,
  topicPerMin: 60,
  ipPublishPerMin: 30,
  ipSubscribePerMin: 60,
  maxBodyBytes: 4096,
  ttlHours: 24,
  maxMessages: 100,
  upstreamEnabled: true,
  publishPaused: false,
};

export function sanitizeParams(input, base = DEFAULT_PARAMS) {
  const out = { ...base };
  if (!input || typeof input !== 'object') return out;
  const num = (key, lo, hi) => {
    const v = Number(input[key]);
    if (Number.isFinite(v)) out[key] = Math.min(hi, Math.max(lo, Math.round(v)));
  };
  num('minTopicLength', 1, 64);
  num('topicPerMin', 1, 100000);
  num('ipPublishPerMin', 1, 100000);
  num('ipSubscribePerMin', 1, 100000);
  num('maxBodyBytes', 256, 1048576);
  num('ttlHours', 1, 24 * 30);
  num('maxMessages', 1, 10000);
  if (typeof input.upstreamEnabled === 'boolean') {
    out.upstreamEnabled = input.upstreamEnabled;
  }
  if (typeof input.publishPaused === 'boolean') {
    out.publishPaused = input.publishPaused;
  }
  return out;
}

export async function sha256Hex(text) {
  const digest = await crypto.subtle.digest('SHA-256', enc.encode(text));
  return [...new Uint8Array(digest)]
    .map((b) => b.toString(16).padStart(2, '0')).join('');
}

function randomToken(bytes = 24) {
  const raw = crypto.getRandomValues(new Uint8Array(bytes));
  return [...raw].map((b) => b.toString(16).padStart(2, '0')).join('');
}

function newId() {
  const alphabet =
    'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
  const bytes = crypto.getRandomValues(new Uint8Array(12));
  return [...bytes].map((b) => alphabet[b % alphabet.length]).join('');
}

function clampStr(value, max) {
  if (value == null) return undefined;
  const s = String(value).slice(0, max);
  return s === '' ? undefined : s;
}

function httpUrl(value) {
  if (!value) return undefined;
  try {
    const u = new URL(String(value));
    return (u.protocol === 'http:' || u.protocol === 'https:')
      ? u.toString() : undefined;
  } catch { return undefined; }
}

/* ---------------- Durable Object: one per topic ---------------- */

export class TopicRoom {
  constructor(ctx, env) {
    this.ctx = ctx;
    this.env = env;
    this.streams = new Set(); // {writer, format, filters}
    this.keepaliveTimer = null;
    this.publishTimes = [];
    // Answer client pings without waking the object.
    try {
      this.ctx.setWebSocketAutoResponse(
        new WebSocketRequestResponsePair('ping', 'pong'));
    } catch { /* older runtimes */ }
  }

  ttlMs(fields) {
    const hours = (fields && fields._ttlHours) ||
      Number(this.env.MESSAGE_TTL_HOURS) || 24;
    return hours * 36e5;
  }
  maxMessages() {
    return this._maxMessages || Number(this.env.MAX_MESSAGES) || 100;
  }

  async loadMessages() {
    const map = await this.ctx.storage.list({ prefix: 'msg:' });
    return [...map.values()].sort((a, b) => a.time - b.time);
  }

  async cleanup(messages, nowMs) {
    const alive = [];
    const drop = [];
    for (const m of messages) {
      if (m.expires * 1000 <= nowMs) drop.push(m);
      else alive.push(m);
    }
    const delivered = alive.filter((m) => m.time * 1000 <= nowMs);
    if (delivered.length > this.maxMessages()) {
      drop.push(...delivered.slice(0, delivered.length - this.maxMessages()));
    }
    if (drop.length) {
      const dropIds = new Set(drop.map((m) => m.id));
      await this.ctx.storage.delete(
        drop.map((m) => `msg:${m.time}:${m.id}`));
      return alive.filter((m) => !dropIds.has(m.id));
    }
    return alive;
  }

  async scheduleAlarm() {
    const nowMs = Date.now();
    const messages = await this.loadMessages();
    const times = [];
    for (const m of messages) {
      if (m.time * 1000 > nowMs) times.push(m.time * 1000); // scheduled
      times.push(m.expires * 1000); // expiry cleanup
    }
    const meta = await this.ctx.storage.get('meta');
    if (meta && meta.pendingUpstreamAt) times.push(meta.pendingUpstreamAt);
    const future = times.filter((t) => t > nowMs);
    if (future.length) {
      await this.ctx.storage.setAlarm(Math.min(...future));
    } else if (messages.length === 0) {
      await this.ctx.storage.deleteAlarm();
    }
  }

  formatLine(event, format) {
    if (format === 'raw') {
      return event.event === 'message'
        ? `${event.message || ''}\n` : '\n';
    }
    if (format === 'sse') {
      return `event: ${event.event}\ndata: ${JSON.stringify(event)}\n\n`;
    }
    return `${JSON.stringify(event)}\n`;
  }

  broadcast(msg) {
    const line = JSON.stringify(msg);
    for (const ws of this.ctx.getWebSockets()) {
      let filters = null;
      try { filters = ws.deserializeAttachment(); } catch { /* none */ }
      if (!matchesFilters(msg, filters)) continue;
      try { ws.send(line); } catch { /* closed */ }
    }
    for (const s of [...this.streams]) {
      if (!matchesFilters(msg, s.filters)) continue;
      s.writer.write(enc.encode(this.formatLine(msg, s.format)))
        .catch(() => this.dropStream(s));
    }
  }

  dropStream(s) {
    this.streams.delete(s);
    try { s.writer.close(); } catch { /* already closed */ }
    if (this.streams.size === 0 && this.keepaliveTimer) {
      clearInterval(this.keepaliveTimer);
      this.keepaliveTimer = null;
    }
  }

  ensureKeepalive(topic) {
    if (this.keepaliveTimer) return;
    this.keepaliveTimer = setInterval(() => {
      const event = {
        id: newId(), time: Math.floor(Date.now() / 1000),
        event: 'keepalive', topic,
      };
      for (const s of [...this.streams]) {
        s.writer.write(enc.encode(this.formatLine(event, s.format)))
          .catch(() => this.dropStream(s));
      }
      if (this.streams.size === 0) {
        clearInterval(this.keepaliveTimer);
        this.keepaliveTimer = null;
      }
    }, KEEPALIVE_MS);
  }

  /* iOS wake via upstream poll_request, coalesced per topic. */
  async maybeUpstream(topic, origin, messageId, force = false) {
    const upstream = (this.env.UPSTREAM_BASE_URL ?? 'https://ntfy.sh')
      .replace(/\/+$/, '');
    if (!upstream || !origin) return;
    const nowMs = Date.now();
    const meta = (await this.ctx.storage.get('meta')) || {};
    if (!force && meta.lastUpstreamAt &&
        nowMs - meta.lastUpstreamAt < UPSTREAM_MIN_INTERVAL_MS) {
      // Trailing wake so a burst still wakes iOS once more.
      meta.pendingUpstreamAt = meta.lastUpstreamAt + UPSTREAM_MIN_INTERVAL_MS;
      meta.pendingUpstreamId = messageId;
      meta.topic = topic; meta.origin = origin;
      await this.ctx.storage.put('meta', meta);
      await this.scheduleAlarm();
      return;
    }
    meta.lastUpstreamAt = nowMs;
    delete meta.pendingUpstreamAt;
    delete meta.pendingUpstreamId;
    meta.topic = topic; meta.origin = origin;
    await this.ctx.storage.put('meta', meta);
    try {
      const hash = await upstreamTopicHash(`${origin}/${topic}`);
      const headers = { 'X-Poll-ID': messageId };
      if (this.env.UPSTREAM_ACCESS_TOKEN) {
        headers.Authorization = `Bearer ${this.env.UPSTREAM_ACCESS_TOKEN}`;
      }
      await fetch(`${upstream}/${hash}`, {
        method: 'POST', headers,
        signal: AbortSignal.timeout(3000),
      });
    } catch { /* wake is best-effort; message is cached here */ }
  }

  async publish(topic, origin, fields) {
    const nowMs = Date.now();
    if (fields._maxMessages) this._maxMessages = fields._maxMessages;
    this.publishTimes = this.publishTimes.filter((t) => nowMs - t < 60_000);
    if (this.publishTimes.length >= (fields._topicPerMin || TOPIC_PUBLISH_PER_MIN)) {
      return { status: 429, error: 'rate limited for this topic' };
    }
    this.publishTimes.push(nowMs);

    const deliverAt = fields.deliverAt || nowMs;
    const msg = {
      id: newId(),
      time: Math.floor(deliverAt / 1000),
      expires: Math.floor((deliverAt + this.ttlMs(fields)) / 1000),
      event: 'message',
      topic,
      message: fields.message || '',
    };
    for (const k of ['title', 'priority', 'tags', 'click', 'actions',
      'icon', 'attachment', 'content_type', 'sequence_id']) {
      if (fields[k] !== undefined) msg[k] = fields[k];
    }
    const stored = deliverAt <= nowMs + 1000
      ? { ...msg, _delivered: true } : msg;
    await this.ctx.storage.put(`msg:${msg.time}:${msg.id}`, stored);
    const messages = await this.cleanup(await this.loadMessages(), nowMs);
    void messages;
    if (deliverAt <= nowMs + 1000) {
      this.broadcast(msg);
      if (fields._upstream !== false) {
        await this.maybeUpstream(topic, origin, msg.id);
      }
    } else {
      const meta = (await this.ctx.storage.get('meta')) || {};
      meta.topic = topic; meta.origin = origin;
      await this.ctx.storage.put('meta', meta);
    }
    await this.scheduleAlarm();
    return { status: 200, msg };
  }

  async subscribe(topic, params, request) {
    const nowMs = Date.now();
    const format = params.get('format') || 'json';
    const poll = params.get('poll') === '1';
    const scheduled = params.get('scheduled') === '1' ||
      params.get('sched') === '1';
    const filters = parseFilters(params);
    let messages = await this.cleanup(await this.loadMessages(), nowMs);
    if (!scheduled) {
      messages = messages.filter((m) => m.time * 1000 <= nowMs + 1000);
    }
    messages = filterSince(messages, params.get('since'), nowMs)
      .filter((m) => matchesFilters(m, filters))
      .map(({ _delivered, ...pub }) => pub);

    if (format === 'ws') {
      if (this.ctx.getWebSockets().length >= MAX_SUBSCRIBERS_PER_TOPIC) {
        return jsonError(429, 'too many subscribers for this topic');
      }
      const pair = new WebSocketPair();
      const [client, server] = Object.values(pair);
      this.ctx.acceptWebSocket(server, [topic]);
      try { server.serializeAttachment(filters); } catch { /* optional */ }
      server.send(JSON.stringify({
        id: newId(), time: Math.floor(nowMs / 1000),
        expires: Math.floor((nowMs + this.ttlMs()) / 1000),
        event: 'open', topic,
      }));
      for (const m of messages) server.send(JSON.stringify(m));
      return new Response(null, { status: 101, webSocket: client });
    }

    const headers = {
      'Content-Type': format === 'sse'
        ? 'text/event-stream'
        : format === 'raw' ? 'text/plain; charset=utf-8'
          : 'application/x-ndjson; charset=utf-8',
      'Cache-Control': 'no-cache',
      'X-Accel-Buffering': 'no',
    };
    if (poll) {
      const body = messages
        .map((m) => this.formatLine(m, format)).join('');
      return new Response(body, { headers });
    }
    if (this.streams.size + this.ctx.getWebSockets().length >=
        MAX_SUBSCRIBERS_PER_TOPIC) {
      return jsonError(429, 'too many subscribers for this topic');
    }
    const { readable, writable } = new TransformStream();
    const writer = writable.getWriter();
    const stream = { writer, format, filters };
    this.streams.add(stream);
    this.ensureKeepalive(topic);
    const open = {
      id: newId(), time: Math.floor(nowMs / 1000),
      expires: Math.floor((nowMs + this.ttlMs()) / 1000),
      event: 'open', topic,
    };
    (async () => {
      try {
        await writer.write(enc.encode(this.formatLine(open, format)));
        for (const m of messages) {
          await writer.write(enc.encode(this.formatLine(m, format)));
        }
      } catch { this.dropStream(stream); }
    })();
    return new Response(readable, { headers });
  }

  async alarm() {
    const nowMs = Date.now();
    const meta = (await this.ctx.storage.get('meta')) || {};
    let messages = await this.cleanup(await this.loadMessages(), nowMs);
    // Deliver scheduled messages that just came due (not yet broadcast:
    // tracked by a delivered flag stored alongside).
    for (const m of messages) {
      if (m.time * 1000 <= nowMs && !m._delivered) {
        m._delivered = true;
        await this.ctx.storage.put(`msg:${m.time}:${m.id}`, m);
        const { _delivered, ...pub } = m;
        void _delivered;
        this.broadcast(pub);
        if (meta.topic && meta.origin) {
          await this.maybeUpstream(meta.topic, meta.origin, m.id);
        }
      }
    }
    if (meta.pendingUpstreamAt && meta.pendingUpstreamAt <= nowMs &&
        meta.topic && meta.origin) {
      await this.maybeUpstream(
        meta.topic, meta.origin, meta.pendingUpstreamId || newId(), true);
    }
    messages = await this.loadMessages();
    void messages;
    await this.scheduleAlarm();
  }

  async fetch(request) {
    const url = new URL(request.url);
    const topic = url.searchParams.get('topic') || '';
    if (url.pathname === '/publish') {
      const body = await request.json();
      const result = await this.publish(body.topic, body.origin, body.fields);
      if (result.error) return jsonError(result.status, result.error);
      return Response.json(result.msg);
    }
    if (url.pathname === '/subscribe') {
      return this.subscribe(topic, url.searchParams, request);
    }
    if (url.pathname === '/admin') {
      // The __admin__ instance stores settings, blocked topics, counters.
      if (request.method === 'GET') {
        return Response.json({
          blocked: (await this.ctx.storage.get('blocked')) || [],
          settings: (await this.ctx.storage.get('settings')) || {},
          stats: (await this.ctx.storage.get('stats')) || {},
        });
      }
      const body = await request.json();
      if (body.action === 'settings') {
        await this.ctx.storage.put('settings', body.settings || {});
        return Response.json({ ok: true });
      }
      if (body.action === 'count') {
        const today = new Date().toISOString().slice(0, 10);
        let stats = (await this.ctx.storage.get('stats')) || {};
        if (stats.date !== today) stats = { date: today };
        for (const k of ['published', 'authFail', 'rateLimited']) {
          if (body[k]) stats[k] = (stats[k] || 0) + body[k];
        }
        await this.ctx.storage.put('stats', stats);
        return Response.json({ ok: true });
      }
      const blocked = (await this.ctx.storage.get('blocked')) || [];
      const set = new Set(blocked);
      if (body.action === 'block') set.add(body.topic);
      if (body.action === 'unblock') set.delete(body.topic);
      await this.ctx.storage.put('blocked', [...set]);
      return Response.json({ blocked: [...set] });
    }
    return jsonError(404, 'not found');
  }

  webSocketMessage() { /* subscribers are read-only; pings auto-answered */ }
  webSocketClose(ws) {
    try { ws.close(); } catch { /* already closed */ }
  }
  webSocketError() { /* runtime cleans up */ }
}

function parseFilters(params) {
  const filters = {};
  for (const k of ['id', 'message', 'title']) {
    if (params.get(k)) filters[k] = params.get(k);
  }
  if (params.get('priority')) {
    filters.priority = params.get('priority').split(',')
      .map((p) => parsePriority(p)).filter(Boolean);
  }
  if (params.get('tags')) filters.tags = parseTags(params.get('tags'));
  return Object.keys(filters).length ? filters : null;
}

function jsonError(status, error, challenge = true) {
  const headers = { 'Access-Control-Allow-Origin': '*' };
  // ntfy apps only send stored credentials after a Basic challenge;
  // without this header they report "WebSocket not supported".
  // Admin API must NOT challenge: browsers would pop a Basic login
  // dialog over the admin page.
  if (status === 401 && challenge) {
    headers['WWW-Authenticate'] = 'Basic realm="ntfy", charset="UTF-8"';
  }
  return Response.json({ code: status * 100 + 1, error },
    { status, headers });
}

/* ---------------- Worker entry ---------------- */

// Approximate per-IP token buckets (per isolate; the per-topic limit in
// the Durable Object is the hard one).
const ipBuckets = new Map();
function ipAllowed(ip, kind, perMin) {
  const now = Date.now();
  const key = `${kind}:${ip}`;
  const refill = perMin || (kind === 'publish' ? 30 : kind === 'auth' ? 5 : 60);
  const burst = kind === 'auth' ? 10 : refill * 2;
  const refillPerMs = refill / 60_000;
  let b = ipBuckets.get(key);
  if (!b) { b = { tokens: burst, last: now }; ipBuckets.set(key, b); }
  b.tokens = Math.min(burst, b.tokens + (now - b.last) * refillPerMs);
  b.last = now;
  if (ipBuckets.size > 10000) ipBuckets.clear();
  if (b.tokens < 1) return false;
  b.tokens -= 1;
  return true;
}

let settingsCache = { data: null, at: 0 };
async function adminData(env, fresh = false) {
  if (!fresh && settingsCache.data &&
      Date.now() - settingsCache.at < 15_000) return settingsCache.data;
  try {
    const stub = env.TOPICS.get(env.TOPICS.idFromName('__admin__'));
    const res = await stub.fetch('https://do/admin');
    const data = await res.json();
    settingsCache = {
      data: {
        blocked: new Set(data.blocked || []),
        settings: data.settings || {},
        stats: data.stats || {},
      },
      at: Date.now(),
    };
  } catch {
    settingsCache.at = Date.now(); /* fail open with last known */
    if (!settingsCache.data) {
      settingsCache.data = { blocked: new Set(), settings: {}, stats: {} };
    }
  }
  return settingsCache.data;
}

function effectiveParams(env, settings) {
  const base = sanitizeParams({
    minTopicLength: Number(env.MIN_TOPIC_LENGTH) || undefined,
    ttlHours: Number(env.MESSAGE_TTL_HOURS) || undefined,
    maxMessages: Number(env.MAX_MESSAGES) || undefined,
  });
  return sanitizeParams(settings.params, base);
}

async function saveSettings(env, settings) {
  const stub = env.TOPICS.get(env.TOPICS.idFromName('__admin__'));
  await stub.fetch('https://do/admin', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ action: 'settings', settings }),
  });
  settingsCache.at = 0;
}

function countStat(env, ctx, patch) {
  const stub = env.TOPICS.get(env.TOPICS.idFromName('__admin__'));
  const job = stub.fetch('https://do/admin', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ action: 'count', ...patch }),
  }).catch(() => {});
  if (ctx && ctx.waitUntil) ctx.waitUntil(job);
}

function topicStub(env, request, topic) {
  const continent = request.cf && request.cf.continent;
  const hints = {
    NA: 'enam', SA: 'sam', EU: 'weur', AF: 'afr',
    AS: 'apac', OC: 'oc',
  };
  const id = env.TOPICS.idFromName(topic);
  const hint = hints[continent];
  return hint ? env.TOPICS.get(id, { locationHint: hint })
    : env.TOPICS.get(id);
}

function tokenEq(a, b) {
  if (typeof a !== 'string' || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

function presentedTokens(request, url) {
  const auth = request.headers.get('Authorization') || '';
  if (auth.startsWith('Bearer ')) return [auth.slice(7)];
  const decode = (value) => {
    try {
      const decoded = atob(value.replace(/-/g, '+').replace(/_/g, '/'));
      // Apps send username:password; accept the token in either field
      // (users often paste it as the username).
      return decoded.includes(':') ? decoded.split(':') : [decoded];
    } catch { return []; }
  };
  if (auth.startsWith('Basic ')) return decode(auth.slice(6));
  const q = url.searchParams.get('auth');
  if (q) return decode(q);
  return [];
}

function presentedToken(request, url) {
  return presentedTokens(request, url)[0] || '';
}

async function authorized(env, settings, request, url) {
  const envToken = env.ACCESS_TOKEN || '';
  const hash = settings.accessTokenHash || '';
  if (!envToken && !hash) return true; // open mode
  for (const token of presentedTokens(request, url)) {
    if (!token) continue;
    if (envToken && tokenEq(token, envToken)) return true;
    if (hash && tokenEq(await sha256Hex(token), hash)) return true;
  }
  return false;
}

/* Scoped agent token: publish-only, single topic (AGENT_TOPIC).
   Lets the owner's AI send alerts without the full access token;
   it cannot subscribe or publish anywhere else. */
async function authorizedAgent(env, settings, request, url, topic) {
  for (const token of presentedTokens(request, url)) {
    if (!token) continue;
    if (env.AGENT_TOKEN && env.AGENT_TOPIC && topic === env.AGENT_TOPIC &&
        tokenEq(token, env.AGENT_TOKEN)) return true;
    if (settings.agentTokenHash && settings.agentTopic &&
        topic === settings.agentTopic &&
        tokenEq(await sha256Hex(token), settings.agentTokenHash)) return true;
  }
  return false;
}

function headerOrQuery(request, url, header, query) {
  return request.headers.get(header) ||
    request.headers.get(`x-${header.toLowerCase()}`) ||
    url.searchParams.get(query) || undefined;
}

async function readPublishFields(request, url, topicFromPath, maxBody = MAX_BODY_BYTES) {
  const nowMs = Date.now();
  const contentType = request.headers.get('Content-Type') || '';
  let body = '';
  let json = null;
  if (request.method === 'POST' || request.method === 'PUT') {
    const buf = await request.arrayBuffer();
    if (buf.byteLength > maxBody * 4) {
      return { error: [413, 'message too large'] };
    }
    body = new TextDecoder().decode(buf);
    if (contentType.includes('application/json') && body.trim()) {
      try { json = JSON.parse(body); } catch {
        return { error: [400, 'invalid JSON body'] };
      }
    }
  }
  const pick = (jsonKey, header, query) =>
    (json && json[jsonKey] !== undefined && json[jsonKey] !== '')
      ? json[jsonKey]
      : headerOrQuery(request, url, header, query);

  const topic = topicFromPath || (json && json.topic) ||
    url.searchParams.get('topic');
  if (!validTopic(topic)) return { error: [400, 'invalid topic'] };

  let message = json ? (json.message ?? '') : body;
  const msgOverride = headerOrQuery(request, url, 'Message', 'message') ||
    url.searchParams.get('m');
  if (!json && msgOverride != null) {
    message = msgOverride.replace(/\\n/g, '\n');
  }
  if (enc.encode(String(message)).length > maxBody) {
    return { error: [413, `message too large (max ${maxBody} bytes)`] };
  }

  const delayValue = pick('delay', 'Delay', 'delay') ||
    headerOrQuery(request, url, 'At', 'at') ||
    headerOrQuery(request, url, 'In', 'in');
  if (delayTooLong(delayValue, nowMs)) {
    return { error: [400, 'delay too long (max 3 days)'] };
  }

  const attach = httpUrl(pick('attach', 'Attach', 'attach'));
  const filename = clampStr(
    decodeEncodedWords(pick('filename', 'Filename', 'filename')), 128);
  const fields = {
    message: String(message),
    title: clampStr(decodeEncodedWords(pick('title', 'Title', 'title') ||
      url.searchParams.get('t')), 256),
    priority: parsePriority(pick('priority', 'Priority', 'priority') ||
      url.searchParams.get('p')),
    tags: parseTags(pick('tags', 'Tags', 'tags') ||
      url.searchParams.get('ta')),
    click: httpUrl(pick('click', 'Click', 'click')),
    icon: httpUrl(pick('icon', 'Icon', 'icon')),
    actions: (json && Array.isArray(json.actions))
      ? json.actions.slice(0, 3)
      : parseActions(pick('actions', 'Actions', 'actions')),
    sequence_id: clampStr(pick('sequence_id', 'Sequence-ID', 'sequence_id'), 64),
    deliverAt: parseDelay(delayValue, nowMs) || undefined,
  };
  const markdown = pick('markdown', 'Markdown', 'markdown') ||
    url.searchParams.get('md');
  if (markdown === true || markdown === 'yes' || markdown === 'true' ||
      contentType.includes('text/markdown')) {
    fields.content_type = 'text/markdown';
  }
  if (attach) {
    fields.attachment = {
      name: filename || attach.split('/').pop() || 'attachment',
      url: attach,
    };
  }
  return { topic, fields };
}

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, OPTIONS',
  'Access-Control-Allow-Headers':
    'Authorization, Content-Type, Title, X-Title, Priority, X-Priority, ' +
    'Tags, X-Tags, Click, X-Click, Actions, X-Actions, Attach, X-Attach, ' +
    'Filename, X-Filename, Icon, X-Icon, Markdown, X-Markdown, Delay, ' +
    'X-Delay, Message, X-Message, X-Poll-ID',
};

function withCors(res) {
  const headers = new Headers(res.headers);
  for (const [k, v] of Object.entries(CORS)) headers.set(k, v);
  return new Response(res.body, {
    status: res.status, statusText: res.statusText, headers,
    webSocket: res.webSocket,
  });
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const parts = url.pathname.split('/').filter(Boolean)
      .map((p) => decodeURIComponent(p));
    const ip = request.headers.get('CF-Connecting-IP') || 'unknown';

    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: CORS });
    }
    if (url.pathname === '/v1/health' || url.pathname === '/health') {
      return withCors(Response.json({ healthy: true, name: 'NTFY-CF', version: '1.0.0' }));
    }
    if (url.pathname === '/robots.txt') {
      return new Response('User-agent: *\nDisallow: /\n');
    }
    if (url.pathname === '/admin') {
      return adminPage(request, env, url);
    }
    if (url.pathname.startsWith('/v1/admin/')) {
      return this.admin(request, env, url, ip);
    }
    if (parts.length === 0) {
      if (request.method === 'GET' || request.method === 'HEAD') {
        return landingPage(request, env, url);
      }
      // JSON publish to /
      return this.publish(request, env, url, ip, null, ctx);
    }
    if (RESERVED.has(parts[0].toLowerCase())) {
      return withCors(jsonError(404, 'not found'));
    }

    const topics = parts[0].split(',');
    if (parts.length === 1) {
      if (request.method === 'GET' || request.method === 'HEAD') {
        if (topics.length === 1 && validTopic(topics[0])) {
          return topicPage(request, url, topics[0]);
        }
        return withCors(jsonError(400, 'invalid topic'));
      }
      if (request.method === 'POST' || request.method === 'PUT') {
        return this.publish(request, env, url, ip, parts[0], ctx);
      }
      return withCors(jsonError(405, 'method not allowed'));
    }

    const sub = parts[1].toLowerCase();
    if (['publish', 'send', 'trigger'].includes(sub) && parts.length === 2) {
      return this.publish(request, env, url, ip, parts[0], ctx);
    }
    if (['json', 'sse', 'raw', 'ws'].includes(sub) && parts.length === 2) {
      return this.subscribe(request, env, url, ip, topics, sub, ctx);
    }
    return withCors(jsonError(404, 'not found'));
  },

  async publish(request, env, url, ip, topicFromPath, ctx) {
    const { blocked, settings } = await adminData(env);
    const params = effectiveParams(env, settings);
    if (params.publishPaused) {
      return withCors(jsonError(503, 'publishing is paused by the admin'));
    }
    if (!ipAllowed(ip, 'publish', params.ipPublishPerMin)) {
      countStat(env, ctx, { rateLimited: 1 });
      return withCors(jsonError(429, 'rate limited'));
    }
    const parsed = await readPublishFields(
      request, url, topicFromPath, params.maxBodyBytes);
    if (parsed.error) {
      return withCors(jsonError(parsed.error[0], parsed.error[1]));
    }
    if (!await authorized(env, settings, request, url) &&
        !await authorizedAgent(env, settings, request, url, parsed.topic)) {
      countStat(env, ctx, { authFail: 1 });
      return withCors(ipAllowed(ip, 'auth')
        ? jsonError(401, 'unauthorized')
        : jsonError(429, 'too many failed attempts'));
    }
    if (parsed.topic.length < params.minTopicLength) {
      return withCors(jsonError(400,
        `topic too short: use at least ${params.minTopicLength} characters ` +
        '(a long random topic name is your password)'));
    }
    if (blocked.has(parsed.topic)) {
      return withCors(jsonError(403, 'topic blocked'));
    }
    parsed.fields._topicPerMin = params.topicPerMin;
    parsed.fields._ttlHours = params.ttlHours;
    parsed.fields._maxMessages = params.maxMessages;
    parsed.fields._upstream = params.upstreamEnabled;
    const stub = topicStub(env, request, parsed.topic);
    const res = await stub.fetch('https://do/publish', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        topic: parsed.topic,
        // iOS hashes the exact subscription URL; normalize to https so a
        // publish via http or a preview host still wakes the right topic.
        origin: ['localhost', '127.0.0.1'].includes(url.hostname)
          ? url.origin : `https://${url.host}`,
        fields: parsed.fields,
      }),
    });
    if (res.status === 200) countStat(env, ctx, { published: 1 });
    if (res.status === 429) countStat(env, ctx, { rateLimited: 1 });
    return withCors(res);
  },

  async subscribe(request, env, url, ip, topics, format, ctx) {
    const { blocked, settings } = await adminData(env);
    const params2 = effectiveParams(env, settings);
    if (!await authorized(env, settings, request, url)) {
      countStat(env, ctx, { authFail: 1 });
      return withCors(ipAllowed(ip, 'auth')
        ? jsonError(401, 'unauthorized')
        : jsonError(429, 'too many failed attempts'));
    }
    if (topics.length > MAX_TOPICS_PER_SUBSCRIPTION ||
        !topics.every(validTopic)) {
      return withCors(jsonError(400, 'invalid topic'));
    }
    if (!ipAllowed(ip, 'subscribe', params2.ipSubscribePerMin)) {
      countStat(env, ctx, { rateLimited: 1 });
      return withCors(jsonError(429, 'rate limited'));
    }
    if (topics.some((t) => blocked.has(t))) {
      return withCors(jsonError(403, 'topic blocked'));
    }
    const params = new URLSearchParams(url.search);
    // ntfy aliases
    if (params.get('po')) params.set('poll', params.get('po'));
    if (params.get('si')) params.set('since', params.get('si'));
    if (request.headers.get('x-poll')) params.set('poll', '1');
    if (request.headers.get('x-since')) {
      params.set('since', request.headers.get('x-since'));
    }
    params.set('format', format);

    if (topics.length === 1) {
      params.set('topic', topics[0]);
      const stub = topicStub(env, request, topics[0]);
      const res = await stub.fetch(
        `https://do/subscribe?${params.toString()}`,
        { headers: request.headers });
      return format === 'ws' ? res : withCors(res);
    }
    return this.subscribeMulti(request, env, topics, format, params);
  },

  /* Fan-in for multi-topic subscriptions (the Android app subscribes to
     all topics on a server over one connection). */
  async subscribeMulti(request, env, topics, format, params) {
    const poll = params.get('poll') === '1';
    if (format === 'ws' && !poll) {
      const pair = new WebSocketPair();
      const [client, server] = Object.values(pair);
      server.accept();
      const open = {
        id: newId(), time: Math.floor(Date.now() / 1000),
        event: 'open', topic: topics.join(','),
      };
      server.send(JSON.stringify(open));
      const upstreams = [];
      for (const topic of topics) {
        const p = new URLSearchParams(params);
        p.set('topic', topic);
        const stub = topicStub(env, request, topic);
        const res = await stub.fetch(`https://do/subscribe?${p.toString()}`,
          { headers: { Upgrade: 'websocket' } });
        const ws = res.webSocket;
        if (!ws) continue;
        ws.accept();
        upstreams.push(ws);
        ws.addEventListener('message', (ev) => {
          try {
            const data = JSON.parse(ev.data);
            if (data.event === 'open') return;
            server.send(ev.data);
          } catch { /* ignore */ }
        });
        ws.addEventListener('close', () => {
          try { server.close(); } catch { /* closed */ }
        });
      }
      server.addEventListener('close', () => {
        for (const ws of upstreams) {
          try { ws.close(); } catch { /* closed */ }
        }
      });
      return new Response(null, { status: 101, webSocket: client });
    }
    // HTTP formats: merge per-topic JSON streams and reformat.
    const { readable, writable } = new TransformStream();
    const writer = writable.getWriter();
    const writeEvent = async (event) => {
      let line;
      if (format === 'raw') {
        line = event.event === 'message' ? `${event.message || ''}\n` : '\n';
      } else if (format === 'sse') {
        line = `event: ${event.event}\ndata: ${JSON.stringify(event)}\n\n`;
      } else {
        line = `${JSON.stringify(event)}\n`;
      }
      await writer.write(enc.encode(line));
    };
    (async () => {
      try {
        if (!poll) {
          await writeEvent({
            id: newId(), time: Math.floor(Date.now() / 1000),
            event: 'open', topic: topics.join(','),
          });
        }
        await Promise.all(topics.map(async (topic) => {
          const p = new URLSearchParams(params);
          p.set('topic', topic);
          p.set('format', 'json');
          const stub = topicStub(env, request, topic);
          const res = await stub.fetch(
            `https://do/subscribe?${p.toString()}`);
          if (!res.body) return;
          const reader = res.body.getReader();
          const decoder = new TextDecoder();
          let buf = '';
          for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            buf += decoder.decode(value, { stream: true });
            let idx;
            while ((idx = buf.indexOf('\n')) >= 0) {
              const line = buf.slice(0, idx);
              buf = buf.slice(idx + 1);
              if (!line.trim()) continue;
              const event = JSON.parse(line);
              if (event.event === 'open') continue;
              await writeEvent(event);
            }
          }
        }));
      } catch { /* client went away */ }
      try { await writer.close(); } catch { /* closed */ }
    })();
    return withCors(new Response(readable, {
      headers: {
        'Content-Type': format === 'sse' ? 'text/event-stream'
          : format === 'raw' ? 'text/plain; charset=utf-8'
            : 'application/x-ndjson; charset=utf-8',
        'Cache-Control': 'no-cache',
        'X-Accel-Buffering': 'no',
      },
    }));
  },

  async admin(request, env, url, ip) {
    const action = url.pathname.split('/').pop();
    const body = request.method === 'POST'
      ? await request.json().catch(() => ({})) : {};
    const { blocked, settings, stats } = await adminData(env, true);
    const params = effectiveParams(env, settings);

    const sessionOk = await validSession(env, settings, request);
    const bearerOk = env.ADMIN_TOKEN &&
      tokenEq(presentedToken(request, url), env.ADMIN_TOKEN);
    const authed = sessionOk || bearerOk;

    if (action === 'setup') {
      if (settings.adminPass) {
        return jsonError(409, 'admin password already set', false);
      }
      const password = String(body.password || '');
      if (password.length < 10) {
        return jsonError(400, 'password must be at least 10 characters', false);
      }
      const salt = randomToken(8);
      settings.adminPass = { salt, hash: await sha256Hex(salt + password) };
      settings.sessionSecret = randomToken(32);
      await saveSettings(env, settings);
      return sessionResponse(env, settings, { ok: true, setup: true });
    }
    if (action === 'login') {
      if (!ipAllowed(ip, 'auth')) {
        return jsonError(429, 'too many failed attempts', false);
      }
      const password = String(body.password || '');
      const ok = settings.adminPass &&
        tokenEq(await sha256Hex(settings.adminPass.salt + password),
          settings.adminPass.hash);
      if (!ok) return jsonError(401, 'wrong password', false);
      if (!settings.sessionSecret) {
        settings.sessionSecret = randomToken(32);
        await saveSettings(env, settings);
      }
      return sessionResponse(env, settings, { ok: true });
    }
    if (action === 'logout') {
      return new Response(JSON.stringify({ ok: true }), {
        headers: {
          'Content-Type': 'application/json',
          'Set-Cookie': 'ntfy_admin=; Path=/; Max-Age=0; HttpOnly; ' +
            'Secure; SameSite=Strict',
        },
      });
    }
    if (!authed) {
      return jsonError(401, settings.adminPass
        ? 'login required' : 'setup required', false);
    }
    if (action === 'status') {
      return Response.json({
        ok: true,
        siteName: settings.siteName || env.SITE_NAME || 'NTFY-CF',
        params,
        accessTokenSet: Boolean(settings.accessTokenHash || env.ACCESS_TOKEN),
        accessTokenFromEnv: Boolean(env.ACCESS_TOKEN),
        agentTokenSet: Boolean(settings.agentTokenHash || env.AGENT_TOKEN),
        agentTopic: settings.agentTopic || env.AGENT_TOPIC || '',
        blocked: [...blocked],
        stats,
      });
    }
    if (action === 'config') {
      settings.params = sanitizeParams(body.params, params);
      if (typeof body.siteName === 'string') {
        settings.siteName = body.siteName.slice(0, 64);
      }
      if (typeof body.agentTopic === 'string') {
        const topic = body.agentTopic.trim();
        if (topic && !validTopic(topic)) {
          return jsonError(400, 'invalid agent topic', false);
        }
        settings.agentTopic = topic;
      }
      await saveSettings(env, settings);
      return Response.json({ ok: true, params: settings.params });
    }
    if (action === 'token') {
      const kind = body.kind === 'agent' ? 'agent' : 'access';
      const key = kind === 'agent' ? 'agentTokenHash' : 'accessTokenHash';
      if (body.action === 'clear') {
        delete settings[key];
        await saveSettings(env, settings);
        return Response.json({ ok: true, cleared: kind });
      }
      const value = body.action === 'generate'
        ? randomToken(24) : String(body.value || '');
      if (value.length < 16) {
        return jsonError(400, 'token must be at least 16 characters', false);
      }
      settings[key] = await sha256Hex(value);
      await saveSettings(env, settings);
      // Plaintext is returned exactly once; only the hash is stored.
      return Response.json({ ok: true, kind, token: value });
    }
    if (action === 'password') {
      const current = String(body.current || '');
      const next = String(body.next || '');
      if (settings.adminPass && !tokenEq(
          await sha256Hex(settings.adminPass.salt + current),
          settings.adminPass.hash)) {
        return jsonError(401, 'wrong current password', false);
      }
      if (next.length < 10) {
        return jsonError(400, 'password must be at least 10 characters', false);
      }
      const salt = randomToken(8);
      settings.adminPass = { salt, hash: await sha256Hex(salt + next) };
      settings.sessionSecret = randomToken(32); // revoke old sessions
      await saveSettings(env, settings);
      return sessionResponse(env, settings, { ok: true });
    }
    if (action === 'list') {
      return Response.json({ blocked: [...blocked] });
    }
    if (action === 'block' || action === 'unblock') {
      if (!validTopic(body.topic)) {
        return jsonError(400, 'invalid topic', false);
      }
      const stub = env.TOPICS.get(env.TOPICS.idFromName('__admin__'));
      const res = await stub.fetch('https://do/admin', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action, topic: body.topic }),
      });
      settingsCache.at = 0;
      return res;
    }
    return jsonError(404, 'not found', false);
  },
};

/* ---------------- simple web pages (EN / 中文) ---------------- */

async function hmacHex(secret, text) {
  const key = await crypto.subtle.importKey(
    'raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' },
    false, ['sign']);
  const sig = await crypto.subtle.sign('HMAC', key, enc.encode(text));
  return [...new Uint8Array(sig)]
    .map((b) => b.toString(16).padStart(2, '0')).join('');
}

async function sessionResponse(env, settings, payload) {
  const exp = Math.floor(Date.now() / 1000) + 7 * 86400;
  const sig = await hmacHex(settings.sessionSecret, String(exp));
  return new Response(JSON.stringify(payload), {
    headers: {
      'Content-Type': 'application/json',
      'Set-Cookie': `ntfy_admin=${exp}.${sig}; Path=/; Max-Age=${7 * 86400}; ` +
        'HttpOnly; Secure; SameSite=Strict',
    },
  });
}

async function validSession(env, settings, request) {
  if (!settings.sessionSecret) return false;
  const cookie = request.headers.get('Cookie') || '';
  const m = cookie.match(/ntfy_admin=(\d+)\.([0-9a-f]+)/);
  if (!m) return false;
  if (Number(m[1]) < Math.floor(Date.now() / 1000)) return false;
  return tokenEq(await hmacHex(settings.sessionSecret, m[1]), m[2]);
}

/* Language: ?lang=zh|en wins, then cookie, then browser, English fallback. */
function pageLang(request, url) {
  const q = url && url.searchParams.get('lang');
  if (q === 'zh' || q === 'en') return q;
  const cookie = request.headers.get('Cookie') || '';
  const m = cookie.match(/ntfy_lang=(zh|en)/);
  if (m) return m[1];
  return (request.headers.get('Accept-Language') || '')
    .toLowerCase().startsWith('zh') ? 'zh' : 'en';
}

function langSwitch(zh) {
  return `<p class="muted" style="text-align:right;margin:0 0 8px">` +
    (zh ? '<b>中文</b> · <a href="?lang=en" onclick="document.cookie=' +
      "'ntfy_lang=en;path=/;max-age=31536000'\">EN</a>"
      : '<a href="?lang=zh" onclick="document.cookie=' +
      "'ntfy_lang=zh;path=/;max-age=31536000'\">中文</a> · <b>EN</b>") +
    '</p>';
}

function devFooter(env, zh) {
  const source = (env && env.SOURCE_URL) ||
    'https://github.com/shijianzhang666666/ntfy-cf';
  return `<p class="muted" style="margin-top:40px;border-top:1px solid #26304a;padding-top:14px">
NTFY-CF v1.0.0 · ${zh ? '开发者' : 'by'} SoleDream ·
<a href="https://dev.cloudtab.app/">dev.cloudtab.app</a> ·
<a href="mailto:cncnjian@hotmail.com">cncnjian@hotmail.com</a><br>
${zh ? '开源许可证' : 'Licensed under'} AGPL-3.0-or-later ·
<a href="${source}">${zh ? '源代码' : 'Source code'}</a></p>`;
}

function pageShell(title, body) {
  return new Response(`<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title}</title>
<style>
body{font-family:system-ui,-apple-system,"Segoe UI",sans-serif;margin:0;
background:#0f1420;color:#e8ecf4;display:flex;justify-content:center}
main{max-width:640px;width:100%;padding:32px 20px 64px;box-sizing:border-box}
h1{font-size:22px;margin:0 0 16px} h2{font-size:17px;margin:36px 0 12px} p{margin:12px 0;line-height:1.6} pre{margin:12px 0} code{background:#1c2436;padding:2px 6px;border-radius:6px;
word-break:break-all} pre{background:#1c2436;padding:14px;border-radius:10px;
white-space:pre-wrap;word-break:break-all} a{color:#8ab4ff} .muted{color:#9aa7bd;font-size:14px}
.msg{border-top:1px solid #26304a;padding:10px 0}
.msg b{display:block} .msg time{color:#9aa7bd;font-size:12px}
input,button{font:inherit;padding:10px;border-radius:8px;border:1px solid #33415e;
background:#141b2c;color:#e8ecf4} button{background:#2b4acb;border:0;cursor:pointer}
.row{display:flex;gap:10px;margin:10px 0} .row input{flex:1;min-width:0}
</style></head><body><main>${body}</main></body></html>`, {
    headers: { 'Content-Type': 'text/html; charset=utf-8' },
  });
}

function landingPage(request, env, url) {
  const zh = pageLang(request, url) === 'zh';
  const name = (env.SITE_NAME || 'NTFY-CF').replace(/[<>&"]/g, '');
  const origin = url.origin;
  const body = zh ? `
<h1>${name}</h1>
<p>兼容 ntfy 协议的推送中转，跑在 Cloudflare 上。装 ntfy App（<a href="https://apps.apple.com/us/app/ntfy/id1625396347">App Store</a> / <a href="https://play.google.com/store/apps/details?id=io.heckel.ntfy">Google Play</a> / <a href="https://f-droid.org/packages/io.heckel.ntfy/">F-Droid</a>），订阅时服务器填
<code>${origin}</code>，主题用一长串随机字符。</p>
<pre>curl -H "Authorization: Bearer <密钥>" -d "你好" ${origin}/你的随机主题名</pre>
<p class="muted">安卓走即时投递长连接；iOS 由上游唤醒后回本站取内容。
管理员入口：<a href="/admin">/admin</a></p>`
    : `
<h1>${name}</h1>
<p>An ntfy-compatible push relay on Cloudflare. Install the ntfy app (<a href="https://apps.apple.com/us/app/ntfy/id1625396347">App Store</a> / <a href="https://play.google.com/store/apps/details?id=io.heckel.ntfy">Google Play</a> / <a href="https://f-droid.org/packages/io.heckel.ntfy/">F-Droid</a>), subscribe with server
<code>${origin}</code> and a long random topic name.</p>
<pre>curl -H "Authorization: Bearer <token>" -d "hello" ${origin}/your-random-topic</pre>
<p class="muted">Android uses instant delivery; iOS is woken upstream
and fetches content from here. Admin: <a href="/admin">/admin</a></p>`;
  return pageShell(name, langSwitch(zh) + body + devFooter(env, zh));
}

function topicPage(request, url, topic) {
  const zh = pageLang(request, url) === 'zh';
  const safeTopic = topic.replace(/[<>&"]/g, '');
  const body = `
<h1>${zh ? '主题' : 'Topic'} <code>${safeTopic}</code></h1>
<p class="muted">${zh
    ? '在 ntfy App 里用本服务器订阅这个主题即可收到推送。下面是最近 24 小时的消息，可直接发一条测试。'
    : 'Subscribe to this topic on this server in the ntfy app to receive pushes. Recent messages (24 h) are below; send a test message here.'}</p>
<div class="row"><input id="tok" type="password" autocomplete="off"
placeholder="${zh ? '访问密钥' : 'Access token'}">
<button id="save">${zh ? '连接' : 'Connect'}</button></div>
<div class="row"><input id="m" placeholder="${zh ? '测试消息' : 'Test message'}">
<button id="send">${zh ? '发送' : 'Send'}</button></div>
<div id="list"></div>
<script>
const topic = ${JSON.stringify(safeTopic)};
const list = document.getElementById('list');
function add(m){
  if(m.event !== 'message') return;
  const div = document.createElement('div'); div.className = 'msg';
  const b = document.createElement('b'); b.textContent = m.title || '';
  const p = document.createElement('div'); p.textContent = m.message || '';
  const t = document.createElement('time');
  t.textContent = new Date(m.time * 1000).toLocaleString();
  div.append(b, p, t); list.prepend(div);
}
let ws = null;
function token(){ return sessionStorage.getItem('ntfy-token') || ''; }
function connect(){
  if(ws) { ws.onclose = null; ws.close(); }
  const auth = token() ? '&auth=' + encodeURIComponent(btoa(token())) : '';
  ws = new WebSocket(location.origin.replace('http', 'ws') + '/' + topic +
    '/ws?since=all' + auth);
  ws.onmessage = (e) => { try { add(JSON.parse(e.data)); } catch {} };
  ws.onclose = () => setTimeout(connect, 5000);
}
document.getElementById('tok').value = token();
document.getElementById('save').onclick = () => {
  sessionStorage.setItem('ntfy-token',
    document.getElementById('tok').value.trim());
  connect();
};
connect();
document.getElementById('send').onclick = async () => {
  const v = document.getElementById('m').value.trim();
  if(!v) return;
  const headers = token() ? { Authorization: 'Bearer ' + token() } : {};
  await fetch('/' + topic, { method: 'POST', body: v, headers });
  document.getElementById('m').value = '';
};
</script>`;
  return pageShell(`${safeTopic} · NTFY-CF`, langSwitch(zh) + body);
}

function adminPage(request, env, url) {
  const zh = pageLang(request, url) === 'zh';
  const t = zh ? {
    title: 'NTFY-CF 后台', setup: '首次设置管理员密码（至少 10 位）',
    login: '管理员登录', password: '密码', current: '当前密码',
    next: '新密码', save: '保存', logout: '退出',
    overview: '概览', today: '今日发布', authFail: '鉴权失败',
    limited: '限流拦截', keys: '密钥', access: '主密钥（发布+订阅）',
    agent: '受限密钥（只能发指定主题）', gen: '生成新密钥',
    set: '设置自定义', clear: '清除', agentTopic: '受限密钥主题',
    params: '防滥用参数', siteName: '站点名称',
    minTopic: '主题最短长度', topicPerMin: '单主题每分钟上限',
    ipPub: '单 IP 发布/分钟', ipSub: '单 IP 订阅/分钟',
    maxBody: '消息最大字节', ttl: '缓存时长（小时）',
    maxMsg: '每主题缓存条数', upstream: 'iOS 上游唤醒',
    paused: '暂停发布', blocked: '封禁主题', block: '封禁',
    unblock: '解封', changePw: '修改管理员密码',
    once: '密钥只显示这一次，请立刻保存：', done: '已保存',
    envNote: '环境变量里也设了密钥，两者都有效。',
  } : {
    title: 'NTFY-CF admin', setup: 'Set the admin password (10+ chars)',
    login: 'Admin login', password: 'Password', current: 'Current password',
    next: 'New password', save: 'Save', logout: 'Log out',
    overview: 'Overview', today: 'Published today', authFail: 'Auth failures',
    limited: 'Rate limited', keys: 'Tokens',
    access: 'Access token (publish + subscribe)',
    agent: 'Agent token (publish to one topic only)', gen: 'Generate',
    set: 'Set custom', clear: 'Clear', agentTopic: 'Agent topic',
    params: 'Anti-abuse limits', siteName: 'Site name',
    minTopic: 'Min topic length', topicPerMin: 'Per-topic / min',
    ipPub: 'Per-IP publish / min', ipSub: 'Per-IP subscribe / min',
    maxBody: 'Max message bytes', ttl: 'Cache TTL (hours)',
    maxMsg: 'Cached per topic', upstream: 'iOS upstream wake',
    paused: 'Pause publishing', blocked: 'Blocked topics', block: 'Block',
    unblock: 'Unblock', changePw: 'Change admin password',
    once: 'Shown once only, save it now:', done: 'Saved',
    envNote: 'An env token is also set; both are valid.',
  };
  const body = `
<h1>${t.title}</h1>
<div id="auth"></div>
<div id="main" style="display:none">
<p class="muted" id="stats"></p>
<h2>${t.keys}</h2>
<p>${t.access}: <b id="accessState"></b></p>
<div class="row"><button data-gen="access">${t.gen}</button>
<button data-clear="access">${t.clear}</button></div>
<div class="row"><input id="customAccess" type="password" autocomplete="off"
placeholder="${t.access}"><button data-set="access">${t.set}</button></div>
<p>${t.agent}: <b id="agentState"></b></p>
<div class="row"><button data-gen="agent">${t.gen}</button>
<button data-clear="agent">${t.clear}</button></div>
<div class="row"><input id="customAgent" type="password" autocomplete="off"
placeholder="${t.agent}"><button data-set="agent">${t.set}</button></div>
<pre id="tokenOut" style="display:none"></pre>
<h2>${t.params}</h2>
<div id="paramForm"></div>
<div class="row"><button id="saveParams">${t.save}</button>
<button id="logout">${t.logout}</button></div>
<h2>${t.blocked}</h2>
<div id="blockedList"></div>
<div class="row"><input id="blockTopic" placeholder="topic">
<button id="blockBtn">${t.block}</button></div>
<h2>${t.changePw}</h2>
<div class="row"><input id="pwCur" type="password" placeholder="${t.current}">
<input id="pwNext" type="password" placeholder="${t.next}">
<button id="pwBtn">${t.save}</button></div>
</div>
<p class="muted" id="msg"></p>
<script>
const T = ${JSON.stringify(t)};
const $ = (id) => document.getElementById(id);
let status = null;
async function api(path, body) {
  const res = await fetch(path, body ? {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  } : {});
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || res.status);
  return data;
}
function showAuth(mode) {
  $('auth').innerHTML = '<p>' + (mode === 'setup' ? T.setup : T.login) +
    '</p><div class="row"><input id="pw" type="password" placeholder="' +
    T.password + '"><button id="authBtn">' +
    (mode === 'setup' ? T.save : T.login) + '</button></div>';
  $('authBtn').onclick = async () => {
    try {
      await api('/v1/admin/' + mode, { password: $('pw').value });
      load();
    } catch (e) { $('msg').textContent = e.message; }
  };
}
const FIELDS = [
  ['siteName', T.siteName, 'text'], ['agentTopic', T.agentTopic, 'text'],
  ['minTopicLength', T.minTopic, 'number'],
  ['topicPerMin', T.topicPerMin, 'number'],
  ['ipPublishPerMin', T.ipPub, 'number'],
  ['ipSubscribePerMin', T.ipSub, 'number'],
  ['maxBodyBytes', T.maxBody, 'number'], ['ttlHours', T.ttl, 'number'],
  ['maxMessages', T.maxMsg, 'number'],
  ['upstreamEnabled', T.upstream, 'checkbox'],
  ['publishPaused', T.paused, 'checkbox'],
];
function render() {
  $('auth').innerHTML = '';
  $('main').style.display = '';
  const st = status.stats || {};
  $('stats').textContent = T.today + ': ' + (st.published || 0) +
    ' · ' + T.authFail + ': ' + (st.authFail || 0) +
    ' · ' + T.limited + ': ' + (st.rateLimited || 0);
  $('accessState').textContent = status.accessTokenSet ? '●' : '○';
  $('agentState').textContent = status.agentTokenSet ? '●' : '○';
  $('paramForm').innerHTML = FIELDS.map(([k, label, type]) => {
    const v = k === 'siteName' ? status.siteName
      : k === 'agentTopic' ? status.agentTopic : status.params[k];
    return '<div class="row" style="margin:6px 0"><label style="flex:1">' +
      label + '</label><input id="f_' + k + '" type="' + type + '"' +
      (type === 'checkbox' ? (v ? ' checked' : '') : ' value="' + v + '"') +
      '></div>';
  }).join('');
  $('blockedList').innerHTML = (status.blocked || []).map((topic) =>
    '<div class="row"><code style="flex:1">' + topic +
    '</code><button data-unblock="' + topic + '">' + T.unblock +
    '</button></div>').join('') || '<p class="muted">-</p>';
  document.querySelectorAll('[data-unblock]').forEach((b) => {
    b.onclick = async () => {
      await api('/v1/admin/unblock', { topic: b.dataset.unblock }); load();
    };
  });
}
async function load() {
  try {
    status = await api('/v1/admin/status');
    render();
  } catch (e) {
    showAuth(e.message === 'setup required' ? 'setup' : 'login');
  }
}
document.querySelectorAll('[data-gen]').forEach((b) => {
  b.onclick = async () => {
    const r = await api('/v1/admin/token',
      { kind: b.dataset.gen, action: 'generate' });
    $('tokenOut').style.display = '';
    $('tokenOut').textContent = T.once + '\\n' + r.token;
    load();
  };
});
document.querySelectorAll('[data-clear]').forEach((b) => {
  b.onclick = async () => {
    await api('/v1/admin/token', { kind: b.dataset.clear, action: 'clear' });
    load();
  };
});
document.querySelectorAll('[data-set]').forEach((b) => {
  b.onclick = async () => {
    const input = b.dataset.set === 'access' ? $('customAccess') : $('customAgent');
    try {
      await api('/v1/admin/token',
        { kind: b.dataset.set, action: 'set', value: input.value.trim() });
      input.value = '';
      $('msg').textContent = T.done;
      load();
    } catch (e) { $('msg').textContent = e.message; }
  };
});
$('saveParams').onclick = async () => {
  const params = {};
  for (const [k, , type] of FIELDS) {
    if (k === 'siteName' || k === 'agentTopic') continue;
    params[k] = type === 'checkbox' ? $('f_' + k).checked
      : Number($('f_' + k).value);
  }
  await api('/v1/admin/config', {
    params, siteName: $('f_siteName').value,
    agentTopic: $('f_agentTopic').value,
  });
  $('msg').textContent = T.done;
  load();
};
$('blockBtn').onclick = async () => {
  await api('/v1/admin/block', { topic: $('blockTopic').value.trim() });
  load();
};
$('pwBtn').onclick = async () => {
  await api('/v1/admin/password',
    { current: $('pwCur').value, next: $('pwNext').value });
  $('msg').textContent = T.done;
};
$('logout').onclick = async () => {
  await api('/v1/admin/logout', {});
  location.reload();
};
load();
</script>`;
  return pageShell(t.title, langSwitch(zh) + body + devFooter(env, zh));
}
