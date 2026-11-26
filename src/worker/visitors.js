// Visitor profiles and chat archives migrate from these legacy KV records to SQLite.
// Moderation flags and thread reverse mappings remain in KV:
//   user:<uid>     -> JSON { thread_id, closed, ...profileFields }
//   thread:<tid>   -> "<uid>"
//   banned:<uid>   -> "1"
//   verified:<uid> -> "trusted" | "turnstile:v1" | "quiz:v1"
//   history:<uid>  -> JSON { photos: [], links: [], pmMessageIds: [] }

import { resolveSupergroupId, safePutJSON } from './config.js';

import { visitorStore } from './visitor-store.js';

export function formatDisplayName(rec = {}) {
  const full = [rec.first_name, rec.last_name].filter(Boolean).join(' ').trim();
  if (full) return full;
  if (rec.username) return `@${rec.username}`;
  if (rec.title) return String(rec.title).trim();
  return `用户 ${rec.userId || ''}`.trim();
}

/**
 * Extracts unique URLs from Telegram message text/caption & entities (`url`, `text_link`).
 */
export function extractLinksFromMessage(msg = {}) {
  const text = String(msg.text || msg.caption || '');
  const entities = [...(msg.entities || []), ...(msg.caption_entities || [])];
  const found = new Set();

  for (const ent of entities) {
    if (ent.type === 'text_link' && ent.url) {
      found.add(normalizeFoundUrl(ent.url));
    } else if (ent.type === 'url' && typeof ent.offset === 'number' && typeof ent.length === 'number') {
      const slice = text.slice(ent.offset, ent.offset + ent.length);
      if (slice) found.add(normalizeFoundUrl(slice));
    }
  }

  // Regex fallback to catch plain URLs and t.me links
  const regex = /(?:https?:\/\/|t\.me\/)[^\s<>"'`\u4e00-\u9fa5]+/gi;
  const matches = text.match(regex) || [];
  for (const m of matches) {
    const cleaned = m.replace(/[),.;!?，。！？；：】）]+$/, '');
    if (cleaned) found.add(normalizeFoundUrl(cleaned));
  }

  return Array.from(found).filter(Boolean);
}

function normalizeFoundUrl(raw) {
  const trimmed = String(raw || '').trim();
  if (!trimmed) return '';
  if (/^https?:\/\//i.test(trimmed)) return trimmed;
  if (/^t\.me\//i.test(trimmed)) return `https://${trimmed}`;
  if (/^[a-z0-9-]+(\.[a-z0-9-]+)+/i.test(trimmed)) return `https://${trimmed}`;
  return '';
}

/**
 * Extracts photo metadata from standard Telegram photo messages or image documents.
 */
export function extractPhotoFromMessage(msg = {}) {
  if (Array.isArray(msg.photo) && msg.photo.length > 0) {
    const largest = msg.photo[msg.photo.length - 1];
    const medium = msg.photo[Math.min(1, msg.photo.length - 1)] || largest;
    if (largest?.file_id) {
      return {
        fileId: largest.file_id,
        thumbFileId: medium?.file_id || largest.file_id,
        caption: String(msg.caption || '').slice(0, 140),
      };
    }
  }

  if (msg.document?.file_id && String(msg.document.mime_type || '').startsWith('image/')) {
    return {
      fileId: msg.document.file_id,
      thumbFileId: msg.document.thumbnail?.file_id || msg.document.thumb?.file_id || msg.document.file_id,
      caption: String(msg.caption || msg.document.file_name || '').slice(0, 140),
    };
  }

  return null;
}

export async function upsertVisitorProfile(env, tgUser, extra = {}) {
  if (!env.TOPIC_MAP || !tgUser?.id) return null;
  const uid = String(tgUser.id);
  const now = new Date().toISOString();
  const patch = visitorIdentity(tgUser);
  if (extra.touchLastSeen !== false) patch.last_seen_at = now;
  if (extra.lastPreview !== undefined) patch.last_preview = String(extra.lastPreview).slice(0, 120);
  if (extra.threadId !== undefined) patch.thread_id = extra.threadId;
  if (extra.closed !== undefined) patch.closed = extra.closed;
  const updated = await visitorStore(env, 'touch', { uid, patch, firstSeen: now, increment: Boolean(extra.incrementMsg) });
  return updated;
}

export function visitorIdentity(user = {}) {
  return Object.fromEntries(['first_name', 'last_name', 'username', 'language_code']
    .filter(key => user[key] != null).map(key => [key, user[key]]));
}

/**
 * Archives bidirectional message counts, photos, links, and private-chat message IDs
 * for a visitor so admin can inspect all shared photos/links and clear history anytime.
 */
export async function recordVisitorExchange(env, userId, msg, options = {}) {
  const uid = String(userId || '');
  if (!env.TOPIC_MAP || !/^\d+$/.test(uid)) return null;

  const {
    sender = 'visitor', // 'visitor' | 'admin'
    pmMessageId = null,
    incrementCount = true,
    preview = '',
  } = options;

  const nowMs = options.at || Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const history = { photos: [], links: [], pmMessageIds: [], messages: [] };
  const eventId = sender + '_' + (pmMessageId || crypto.randomUUID());

  const photo = extractPhotoFromMessage(msg);
  if (photo) {
    history.photos.unshift({
      id: `p_${eventId}`,
      fileId: photo.fileId,
      thumbFileId: photo.thumbFileId,
      caption: photo.caption,
      sender,
      at: nowIso,
    });
  }

  const urls = extractLinksFromMessage(msg);
  const snippet = String(msg.text || msg.caption || '').trim().slice(0, 90);
  if (urls.length > 0) {
    for (const url of urls) {
      history.links.push({
        id: `l_${eventId}_${history.links.length}`,
        url,
        snippet,
        sender,
        at: nowIso,
      });
    }

  }

  const numericPmId = pmMessageId && Number.isFinite(Number(pmMessageId)) ? Number(pmMessageId) : null;
  const topicId = options.topicMessageId ?? (sender === 'admin' ? msg.message_id : null);
  const numericTopicId = Number(topicId) || null;

  if (numericPmId) {
    history.pmMessageIds.unshift({
      id: numericPmId,
      topicMsgId: numericTopicId,
      sender,
      at: nowMs,
    });
  }

  const rawMsgText = String(msg?.text || msg?.caption || '').trim();
  const mediaTag = !photo
    ? msg?.video
      ? '[视频]'
      : msg?.voice
        ? '[语音]'
        : msg?.sticker
          ? `[贴纸 ${msg.sticker.emoji || ''}]`.trim()
          : msg?.document
            ? `[文件 ${msg.document.file_name || ''}]`.trim()
            : ''
    : '';

  if (rawMsgText || photo || mediaTag) {
    history.messages.push({
      id: `m_${eventId}`,
      sender,
      text: rawMsgText.slice(0, 1500),
      mediaTag,
      photoFileId: photo?.fileId || '',
      thumbFileId: photo?.thumbFileId || '',
      pmMessageId: numericPmId,
      topicMsgId: numericTopicId,
      at: nowIso,
    });
  }

  const result = await visitorStore(env, 'append', {
    uid, entries: history, sender, pm: numericPmId, preview, at: nowIso,
    incrementCount, reopen: options.reopen, identity: sender === 'visitor' ? visitorIdentity(msg.from) : {},
  });
  return result;
}

// A Telegram delivery is irreversible. Retry only its archive, using the PM id as the receipt.
export async function archiveDeliveredExchange(env, uid, msg, options) {
  const at = Date.now();
  try {
    return { ...await recordVisitorExchange(env, uid, msg, { ...options, at }), status: 'saved' };
  } catch (error) {
    console.error('Could not archive delivered message', error.message);
    try {
      if (!options.pmMessageId) throw new Error('Missing delivery receipt');
      await safePutJSON(env.TOPIC_MAP, `pending-archive:${uid}:${options.sender}:${options.pmMessageId}`,
        { msg, options, at }, { expirationTtl: 7 * 86400 });
      return { status: 'pending' };
    } catch (queueError) {
      console.error('Could not queue archive retry', queueError.message);
      return { status: 'failed' };
    }
  }
}

async function replayPendingArchives(env, uid) {
  let cursor;
  do {
    const page = await env.TOPIC_MAP.list({ prefix: `pending-archive:${uid}:`, cursor, limit: 50 });
    for (const { name } of page.keys) {
      const pending = await env.TOPIC_MAP.get(name, { type: 'json' });
      if (!pending) continue;
      await recordVisitorExchange(env, uid, pending.msg, { ...pending.options, at: pending.at });
      await env.TOPIC_MAP.delete(name);
    }
    cursor = page.list_complete ? null : page.cursor;
  } while (cursor);
}

export async function getVisitorHistory(env, userId, retryPending = true) {
  const uid = String(userId || '');
  if (!env.TOPIC_MAP || !/^\d+$/.test(uid)) {
    return { photos: [], links: [], pmMessageIds: [], messages: [] };
  }
  if (retryPending) await replayPendingArchives(env, uid);
  return visitorStore(env, 'history', { uid });
}

/**
 * Clears visitor archived photos, links & message counts.
 * When mode === 'full', also deletes the visitor's Forum Topic in SUPERGROUP_ID
 * (wiping all topic history regardless of 48h limit) and attempts to delete recorded
 * private-chat messages within Telegram's 48-hour deletion window.
 */
export async function clearVisitorHistory(env, userId, mode = 'archive', tgCallFn = null) {
  const uid = String(userId || '');
  if (!env.TOPIC_MAP || !/^\d+$/.test(uid)) {
    throw new Error('Invalid userId');
  }

  await replayPendingArchives(env, uid);
  const { history, threadId } = await visitorStore(env, 'clear', { uid });
  // Erase the legacy private archive as well. The committed import marker prevents resurrection.
  await env.TOPIC_MAP.delete(`history:${uid}`);
  let deletedTopic = false;
  let deletedPmCount = 0;

  if (mode === 'full' && tgCallFn && env.BOT_TOKEN) {
    // 1. Delete recorded private-chat messages within 48h window
    const cutoff = Date.now() - 47.5 * 3600 * 1000;
    const recentIds = history.pmMessageIds
      .filter((item) => item?.id && (!item.at || item.at >= cutoff))
      .map((item) => Number(item.id))
      .filter((id, idx, arr) => Number.isFinite(id) && arr.indexOf(id) === idx);

    for (let i = 0; i < recentIds.length; i += 100) {
      const batch = recentIds.slice(i, i + 100);
      try {
        await tgCallFn(env, 'deleteMessages', {
          chat_id: Number(uid),
          message_ids: batch,
        });
        deletedPmCount += batch.length;
      } catch {
        // Fallback: delete individually so one un-deletable message doesn't fail the batch
        for (const msgId of batch) {
          try {
            await tgCallFn(env, 'deleteMessage', { chat_id: Number(uid), message_id: msgId });
            deletedPmCount += 1;
          } catch {
            // Ignore Telegram 48h / already-deleted errors
          }
        }
      }
    }

    // 2. Delete the visitor's entire Forum Topic in admin supergroup (no 48h limit!)
    const supergroupId = await resolveSupergroupId(env);
    if (threadId && supergroupId) {
      const oldThreadId = threadId;
      try {
        await tgCallFn(env, 'deleteForumTopic', {
          chat_id: supergroupId,
          message_thread_id: Number(oldThreadId),
        });
        deletedTopic = true;
      } catch {
        // Topic may already be deleted
      }
      await visitorStore(env, 'forgetThread', { uid, threadId });
      await env.TOPIC_MAP.delete(`thread:${oldThreadId}`);
    }
  }


  const visitor = await getVisitorDetail(env, uid);
  return { visitor, deletedTopic, deletedPmCount };
}

export async function getVisitorDetail(env, userId, knownSupergroupId = null) {
  const uid = String(userId);
  if (!env.TOPIC_MAP) return null;

  const [rec, bannedVal, verifiedVal, resolvedGroupId] = await Promise.all([
    visitorStore(env, 'profile', { uid }),
    env.TOPIC_MAP.get(`banned:${uid}`),
    env.TOPIC_MAP.get(`verified:${uid}`),
    knownSupergroupId !== null ? Promise.resolve(knownSupergroupId) : resolveSupergroupId(env),
  ]);

  return formatVisitor(uid, rec, bannedVal, verifiedVal, resolvedGroupId);
}

function formatVisitor(uid, rec, bannedVal, verifiedVal, resolvedGroupId) {
  if (!rec && !bannedVal && !verifiedVal) {
    return null;
  }

  const base = rec || { userId: uid };
  const isBanned = bannedVal === '1';
  const isTrusted = verifiedVal === 'trusted';
  const isVerified = Boolean(verifiedVal);
  const isClosed = Boolean(base.closed);

  let status = 'pending';
  if (isBanned) status = 'banned';
  else if (isClosed) status = 'closed';
  else if (isTrusted) status = 'trusted';
  else if (isVerified) status = 'verified';

  const supergroupClean = String(resolvedGroupId || '').replace(/^-100/, '');
  const topicLink =
    supergroupClean && base.thread_id
      ? `https://t.me/c/${supergroupClean}/${base.thread_id}`
      : '';

  const totalMsgs = Number(base.msg_count || 0);
  const visitorMsgs =
    base.visitor_msg_count !== undefined ? Number(base.visitor_msg_count || 0) : totalMsgs;
  const adminMsgs = Number(base.admin_msg_count || 0);

  return {
    userId: uid,
    displayName: formatDisplayName({ ...base, userId: uid }),
    first_name: base.first_name || '',
    last_name: base.last_name || '',
    username: base.username || '',
    language_code: base.language_code || '',
    thread_id: base.thread_id || null,
    topicLink,
    first_seen_at: base.first_seen_at || null,
    last_seen_at: base.last_seen_at || null,
    msg_count: Math.max(totalMsgs, visitorMsgs + adminMsgs),
    visitor_msg_count: visitorMsgs,
    admin_msg_count: adminMsgs,
    photo_count: Number(base.photo_count || 0),
    link_count: Number(base.link_count || 0),
    last_preview: base.last_preview || '',
    note: base.note || '',
    isBanned,
    isTrusted,
    isVerified,
    isClosed,
    status,
  };
}

export async function listVisitors(env, options = {}) {
  const { search = '', filter = 'all', limit = 60, offset = 0 } = options;
  if (!env.TOPIC_MAP) {
    return { stats: { total: 0, active: 0, trusted: 0, banned: 0, closed: 0 }, items: [] };
  }

  const supergroupId = await resolveSupergroupId(env);
  const details = [];
  let after = '';
  while (true) {
    const rows = await visitorStore(env, 'directory', { after });
    if (!rows.length) break;
    const [banned, verified] = await Promise.all(['banned:', 'verified:'].map(prefix =>
      env.TOPIC_MAP.get(rows.map(([id]) => prefix + id))
    ));
    for (const [id, profile] of rows) {
      const detail = formatVisitor(id, profile, banned.get('banned:' + id), verified.get('verified:' + id), supergroupId);
      if (detail) details.push(detail);
    }
    if (rows.length < 100) break;
    after = rows[rows.length - 1][0];
  }

  details.sort((a, b) => {
    const ta = a.last_seen_at ? Date.parse(a.last_seen_at) : 0;
    const tb = b.last_seen_at ? Date.parse(b.last_seen_at) : 0;
    return tb - ta || a.userId.localeCompare(b.userId);
  });

  const stats = {
    total: details.length,
    active: details.filter((v) => !v.isBanned && !v.isClosed).length,
    trusted: details.filter((v) => v.isTrusted && !v.isBanned).length,
    banned: details.filter((v) => v.isBanned).length,
    closed: details.filter((v) => v.isClosed && !v.isBanned).length,
  };

  const q = String(search || '').trim().toLowerCase();
  const filtered = details.filter((v) => {
    if (filter === 'banned' && !v.isBanned) return false;
    if (filter === 'trusted' && (!v.isTrusted || v.isBanned)) return false;
    if (filter === 'closed' && (!v.isClosed || v.isBanned)) return false;
    if (filter === 'active' && (v.isBanned || v.isClosed)) return false;
    if (q) {
      const hay = `${v.displayName} ${v.username} ${v.userId} ${v.note} ${v.last_preview}`.toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });

  return {
    stats,
    items: filtered.slice(offset, offset + limit),
    nextOffset: offset + limit < filtered.length ? offset + limit : null,
  };
}

/**
 * Cache the admin overview until the next mutation or the ten-minute expiry.
 * Automatically invalidated whenever a visitor chats or admin moderates a visitor.
 */
export async function getVisitorOverview(env) {
  if (!env.TOPIC_MAP) {
    return { stats: { total: 0, active: 0, trusted: 0, banned: 0, closed: 0 }, recent: [], cached: false };
  }
  const { cached, revision } = await visitorStore(env, 'summary');
  if (cached) return { stats: cached.stats, recent: cached.recent, cached: true };
  const listed = await listVisitors(env, { limit: 5 });
  await visitorStore(env, 'cacheSummary', { revision, summary: { stats: listed.stats, recent: listed.items } });
  return {
    stats: listed.stats,
    recent: listed.items,
    cached: false,
  };
}

export async function applyVisitorAction(env, userId, action, payload = {}) {
  const uid = String(userId);
  if (!env.TOPIC_MAP || !/^\d+$/.test(uid)) {
    throw new Error('Invalid userId');
  }

  const patch = {};
  switch (action) {
    case 'ban':
      await env.TOPIC_MAP.put(`banned:${uid}`, '1');
      patch.casExempt = false;
      break;
    case 'unban':
      await env.TOPIC_MAP.delete(`banned:${uid}`);
      await env.TOPIC_MAP.delete(`verify_cool:${uid}`);
      await env.TOPIC_MAP.delete(`verify_cool_hint:${uid}`);
      patch.casExempt = true;
      break;
    case 'trust':
      await env.TOPIC_MAP.delete(`banned:${uid}`);
      await env.TOPIC_MAP.delete(`verify_cool:${uid}`);
      await env.TOPIC_MAP.delete(`verify_cool_hint:${uid}`);
      await env.TOPIC_MAP.put(`verified:${uid}`, 'trusted');
      await env.TOPIC_MAP.delete(`needs_verify:${uid}`);
      break;
    case 'reset':
      await env.TOPIC_MAP.delete(`verified:${uid}`);
      await env.TOPIC_MAP.delete(`verify_cool:${uid}`);
      await env.TOPIC_MAP.delete(`verify_cool_hint:${uid}`);
      await env.TOPIC_MAP.put(`needs_verify:${uid}`, '1', { expirationTtl: 600 });
      break;
    case 'close':
      patch.closed = true;
      break;
    case 'open':
      patch.closed = false;
      break;
    case 'note':
      patch.note = String(payload.note || '').slice(0, 300);
      break;
    default:
      throw new Error(`Unsupported action: ${action}`);
  }

  await visitorStore(env, 'touch', { uid, patch });
  return await getVisitorDetail(env, uid);
}

/**
 * Recalls an admin reply sent to a visitor in private chat (either matching a replied-to topic message
 * or falling back to the most recent admin reply within 48 hours).
 */
export async function recallAdminVisitorMessage(
  env,
  userId,
  replyToTopicMsgId = null,
  tgCallFn = null,
  explicitPmMessageId = null
) {
  const uid = String(userId || '');
  if (!env.TOPIC_MAP || !/^\d+$/.test(uid) || typeof tgCallFn !== 'function') {
    return { ok: false, error: '参数无效' };
  }
  const history = await getVisitorHistory(env, uid);
  const list = Array.isArray(history.pmMessageIds) ? history.pmMessageIds : [];
  const idx = explicitPmMessageId
    ? list.findIndex((m) => Number(m?.id) === Number(explicitPmMessageId) && m?.sender !== 'visitor')
    : replyToTopicMsgId
      ? list.findIndex((m) => Number(m?.topicMsgId) === Number(replyToTopicMsgId) && m?.sender !== 'visitor')
      : list.findIndex((m) => m?.sender === 'admin');

  if (idx === -1) {
    return {
      ok: false,
      error: replyToTopicMsgId
        ? '未找到该条消息对应的私聊记录（仅支持撤回站长发出的近期消息）'
        : '暂无可撤回的站长近期回复记录',
    };
  }

  const target = list[idx];
  try {
    await tgCallFn(env, 'deleteMessage', {
      chat_id: Number(uid),
      message_id: Number(target.id),
    });
  } catch (err) {
    return { ok: false, error: `撤回失败（可能已超过 Telegram 48 小时撤回时限）：${err.message}` };
  }

  // If recalled from Mini App (`explicitPmMessageId`) and a mirrored topic message exists, clean it up too
  if (explicitPmMessageId && target.topicMsgId) {
    const supergroupId = await resolveSupergroupId(env);
    if (supergroupId) {
      await tgCallFn(env, 'deleteMessage', {
        chat_id: supergroupId,
        message_id: Number(target.topicMsgId),
      }).catch(() => {});
    }
  }

  await visitorStore(env, 'recall', { uid, pm: Number(target.id) });
  return { ok: true, deletedPmMessageId: target.id };
}
