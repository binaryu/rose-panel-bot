import { tgCall } from './telegram.js';

// This fetch interface is reachable only through the Worker binding.
const CAPS = { messages: 60, photos: 150, links: 200, pmMessageIds: 200 };
const emptyHistory = () => ({ photos: [], links: [], pmMessageIds: [], messages: [] });

export async function visitorStore(env, op, args = {}) {
  const namespace = env.VISITOR_STORE;
  if (!namespace) throw new Error('缺少 VISITOR_STORE 绑定，请使用仓库中的 Wrangler 配置升级 Worker');
  const stub = namespace.get(namespace.idFromName('visitors'));
  const res = await stub.fetch('https://store.internal/', {
    method: 'POST', body: JSON.stringify({ op, ...args }),
  });
  if (!res.ok) throw new Error('访客存储暂时不可用');
  return res.json();
}

export class VisitorStore {
  constructor(ctx, env) {
    this.storage = ctx.storage;
    this.sql = ctx.storage.sql;
    this.kv = env.TOPIC_MAP;
    this.env = env;
    this.creatingTopics = new Map();
    this.summary = null;
    this.revision = crypto.randomUUID();
    this.sql.exec(`CREATE TABLE IF NOT EXISTS profiles (uid TEXT PRIMARY KEY, data TEXT);
      CREATE TABLE IF NOT EXISTS imported (uid TEXT PRIMARY KEY);
      CREATE TABLE IF NOT EXISTS entries (seq INTEGER PRIMARY KEY, uid TEXT, kind TEXT, sender TEXT, pm INTEGER, at INTEGER, data TEXT);
      CREATE INDEX IF NOT EXISTS entry_order ON entries(uid, kind, at, seq);
      CREATE INDEX IF NOT EXISTS entry_pm ON entries(uid, sender, pm);
      CREATE TABLE IF NOT EXISTS receipts (uid TEXT, sender TEXT, pm INTEGER, PRIMARY KEY(uid,sender,pm));
      CREATE TABLE IF NOT EXISTS cleared (uid TEXT PRIMARY KEY, at INTEGER);
      CREATE TABLE IF NOT EXISTS rates (key TEXT PRIMARY KEY, hits INTEGER, expires INTEGER);
      CREATE INDEX IF NOT EXISTS rate_expiry ON rates(expires);
      CREATE TABLE IF NOT EXISTS migration (prefix TEXT PRIMARY KEY, cursor TEXT);`);
  }

  profile(uid) {
    const row = [...this.sql.exec('SELECT data FROM profiles WHERE uid=?', uid)][0];
    return row?.data ? JSON.parse(row.data) : null;
  }

  save(uid, rec) {
    this.sql.exec('INSERT OR REPLACE INTO profiles VALUES (?,?)', uid, JSON.stringify(rec));
    this.summary = null;
    this.revision = crypto.randomUUID();
    return rec;
  }

  async seedProfile(uid) {
    if ([...this.sql.exec('SELECT 1 FROM profiles WHERE uid=?', uid)].length) return;
    const raw = await this.kv.get('user:' + uid);
    if (raw) this.sql.exec('INSERT OR IGNORE INTO profiles VALUES (?,?)', uid, raw);
  }

  add(uid, kind, data, sender, pm) {
    const at = typeof data.at === 'number' ? data.at : Date.parse(data.at) || 0;
    this.sql.exec('INSERT INTO entries(uid,kind,sender,pm,at,data) VALUES (?,?,?,?,?,?)',
      uid, kind, sender || '', pm || null, at, JSON.stringify(data));
  }

  async seedHistory(uid) {
    const seeded = () => [...this.sql.exec('SELECT 1 FROM imported WHERE uid=?', uid)].length;
    if (seeded()) return;
    const legacy = await this.kv.get('history:' + uid, { type: 'json' });
    this.storage.transactionSync(() => {
      if (seeded()) return;
      const messages = legacy?.messages || [];
      for (const [kind, cap] of Object.entries(CAPS)) {
        const rows = legacy?.[kind] || [];
        const ordered = kind === 'messages' ? rows.slice(-cap) : rows.slice(0, cap).reverse();
        for (const row of ordered) {
          const pm = kind === 'pmMessageIds' ? row.id : row.pmMessageId ||
            messages.find(m => m.at === row.at && m.sender === row.sender)?.pmMessageId;
          this.add(uid, kind, row, row.sender, pm);
          if (pm && row.sender) this.sql.exec('INSERT OR IGNORE INTO receipts VALUES (?,?,?)', uid, row.sender, pm);
        }
      }
      this.sql.exec('INSERT INTO imported VALUES (?)', uid);
    });
  }

  history(uid) {
    const history = emptyHistory();
    for (const row of this.sql.exec('SELECT kind,data FROM entries WHERE uid=? ORDER BY at,seq', uid)) {
      history[row.kind].push(JSON.parse(row.data));
    }
    for (const kind of ['photos','links','pmMessageIds']) history[kind].reverse();
    return history;
  }

  mediaCounts(uid) {
    const counts = { photo_count: 0, link_count: 0 };
    for (const row of this.sql.exec("SELECT kind,COUNT(*) AS n FROM entries WHERE uid=? AND kind IN ('photos','links') GROUP BY kind", uid)) {
      counts[row.kind === 'photos' ? 'photo_count' : 'link_count'] = row.n;
    }
    return counts;
  }

  append(uid, { entries, sender, pm, preview, at, incrementCount, identity, reopen }) {
    const rec = this.profile(uid) || { userId: uid };
    const message = entries.messages[0] || null;
    const cleared = [...this.sql.exec('SELECT at FROM cleared WHERE uid=?', uid)][0];
    if (cleared && Date.parse(at) < cleared.at) return { message: null, cleared: true };
    if (pm) {
      const inserted = this.sql.exec('INSERT OR IGNORE INTO receipts VALUES (?,?,?)', uid, sender, pm);
      if (inserted.rowsWritten === 0) {
        const row = [...this.sql.exec("SELECT data FROM entries WHERE uid=? AND sender=? AND pm=? AND kind='messages'", uid, sender, pm)][0];
        return { message: row ? JSON.parse(row.data) : null, duplicate: true };
      }
    }
    for (const [kind, rows] of Object.entries(entries)) {
      if (!rows.length) continue;
      for (const row of rows) this.add(uid, kind, row, sender, pm);
      this.sql.exec(`DELETE FROM entries WHERE seq IN
        (SELECT seq FROM entries WHERE uid=? AND kind=? ORDER BY at DESC,seq DESC LIMIT -1 OFFSET ?)`, uid, kind, CAPS[kind]);
    }
    const visitorCount = Number(rec.visitor_msg_count ?? rec.msg_count) || 0;
    const adminCount = Number(rec.admin_msg_count) || 0;
    rec.visitor_msg_count = visitorCount + Number(incrementCount && sender === 'visitor');
    rec.admin_msg_count = adminCount + Number(incrementCount && sender === 'admin');
    rec.msg_count = rec.visitor_msg_count + rec.admin_msg_count;
    Object.assign(rec, this.mediaCounts(uid));
    const newest = !rec.last_seen_at || at >= rec.last_seen_at;
    if (newest) Object.assign(rec, identity, { last_seen_at: at });
    if (reopen && newest) rec.closed = false;
    rec.first_seen_at ||= at;
    if (preview && newest) rec.last_preview = (sender === 'admin' ? '我：' + preview : preview).slice(0, 120);
    this.save(uid, rec);
    return { message, totalCount: rec.msg_count, photoCount: rec.photo_count, linkCount: rec.link_count,
      photoAdded: Boolean(entries.photos.length), linksAdded: entries.links.length };
  }

  async ensureTopic(uid, args) {
    // Only the creator sends the welcome card. Other concurrent deliveries share its topic.
    const pending = this.creatingTopics.get(uid);
    if (pending) return { threadId: (await pending).threadId, isNew: false };
    const create = async () => {
      let rec = this.profile(uid) || { userId: uid };
      if (rec.thread_id) {
        const key = 'thread:' + rec.thread_id;
        if (!(await this.kv.get(key))) await this.kv.put(key, uid);
        return { threadId: rec.thread_id, isNew: false };
      }
      const created = await tgCall(this.env, 'createForumTopic', {
        chat_id: args.group, name: args.title, icon_color: 16478047,
      });
      const threadId = created.result.message_thread_id;
      rec = this.profile(uid) || rec;
      const now = new Date().toISOString();
      this.save(uid, { ...rec, ...args.identity, thread_id: threadId, closed: false,
        first_seen_at: rec.first_seen_at || now, last_seen_at: now, last_preview: args.preview });
      await this.kv.put('thread:' + threadId, uid);
      return { threadId, isNew: true };
    };
    const started = create();
    this.creatingTopics.set(uid, started);
    try { return await started; }
    finally { this.creatingTopics.delete(uid); }
  }

  // A checkpoint advances only after its entire page commits. Old, partial KV migration flags are ignored.
  async migrateDirectory() {
    for (const prefix of ['index', 'user:', 'banned:']) {
      while (true) {
        const checkpoint = [...this.sql.exec('SELECT cursor FROM migration WHERE prefix=?', prefix)][0];
        if (checkpoint?.cursor === 'done') break;
        const cursor = checkpoint?.cursor || undefined;
        const page = prefix === 'index' ? null : await this.kv.list({ prefix, cursor, limit: 100 });
        const ids = (page ? page.keys.map(k => k.name.slice(prefix.length)) :
          (await this.kv.get('visitors:index', { type: 'json' }) || [])).map(String).filter(id => /^\d+$/.test(id));
        for (let i = 0; i < ids.length; i += 100) {
          const batch = ids.slice(i, i + 100);
          const records = await this.kv.get(batch.map(id => 'user:' + id));
          this.storage.transactionSync(() => {
            for (const id of batch) {
              this.sql.exec('INSERT OR IGNORE INTO profiles VALUES (?,?)', id, records.get('user:' + id) || null);
            }
          });
        }
        const next = !page || page.list_complete ? 'done' : page.cursor;
        if (!next || next === cursor) throw new Error('Invalid KV list cursor');
        this.sql.exec(`INSERT INTO migration VALUES (?,?) ON CONFLICT(prefix) DO UPDATE SET cursor=excluded.cursor
          WHERE migration.cursor=?`, prefix, next, cursor || '');
      }
    }
  }

  async fetch(request) {
    const { op, uid, ...args } = await request.json();
    if (op === 'summary') {
      const valid = this.summary && Date.now() - this.summary.cachedAt < 600_000;
      return Response.json({ revision: this.revision, cached: valid ? this.summary : null });
    }
    if (op === 'cacheSummary') {
      if (args.revision === this.revision) this.summary = { ...args.summary, cachedAt: Date.now() };
      return Response.json(null);
    }
    if (op === 'directory') {
      await this.migrateDirectory();
      const rows = [...this.sql.exec('SELECT uid,data FROM profiles WHERE uid>? ORDER BY uid LIMIT 100',
        String(args.after || ''))].map(r => [r.uid, r.data ? JSON.parse(r.data) : null]);
      return Response.json(rows);
    }
    if (!/^\d+$/.test(uid)) return new Response('Invalid visitor', { status: 400 });
    if (op === 'rate') {
      const now = Date.now();
      this.sql.exec('DELETE FROM rates WHERE expires <= ?', now);
      const result = this.sql.exec(`INSERT INTO rates VALUES (?,1,?) ON CONFLICT(key) DO UPDATE SET
        hits=hits+1, expires=excluded.expires WHERE hits < ? RETURNING hits`, args.key, now + args.windowSec * 1000, args.limit);
      return Response.json([...result].length > 0);
    }
    await this.seedProfile(uid);
    if (op === 'topic') return Response.json(await this.ensureTopic(uid, args));
    if (['append','history','clear','recall'].includes(op)) await this.seedHistory(uid);
    const value = this.storage.transactionSync(() => {
      const rec = this.profile(uid) || { userId: uid };
      switch (op) {
        case 'profile': return this.profile(uid);
        case 'touch': {
          const patch = args.patch;
          if (args.increment) {
            patch.visitor_msg_count = (Number(rec.visitor_msg_count ?? rec.msg_count) || 0) + 1;
            patch.msg_count = patch.visitor_msg_count + (Number(rec.admin_msg_count) || 0);
          }
          if (args.firstSeen) rec.first_seen_at ||= args.firstSeen;
          return this.save(uid, { ...rec, ...patch });
        }
        case 'append': return this.append(uid, args);
        case 'history': return this.history(uid);
        case 'clear': {
          const snapshot = this.history(uid);
          this.sql.exec('INSERT OR REPLACE INTO cleared VALUES (?,?)', uid, Date.now());
          this.sql.exec('DELETE FROM entries WHERE uid=?', uid);
          this.sql.exec('DELETE FROM receipts WHERE uid=?', uid);
          this.save(uid, { ...rec, msg_count: 0, visitor_msg_count: 0, admin_msg_count: 0,
            photo_count: 0, link_count: 0, last_preview: '' });
          return { history: snapshot, threadId: rec.thread_id || null };
        }
        case 'forgetThread':
          if (String(rec.thread_id) === String(args.threadId)) { delete rec.thread_id; this.save(uid, rec); }
          return null;
        case 'recall':
          this.sql.exec("DELETE FROM entries WHERE uid=? AND sender!='visitor' AND pm=?", uid, args.pm);
          this.save(uid, { ...rec, ...this.mediaCounts(uid) });
          return null;
        default: throw new Error('Unknown visitor storage operation');
      }
    });
    return Response.json(value);
  }
}
