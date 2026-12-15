/**
 * ask_bot: mail a question to an Orca bot and find its answer.
 *
 * The bot answers by mail to the asker (the bridge's sender terminal). Orca
 * links an answer to the question through payload.requestId (bot answers) or
 * thread_id (plain replies), so the bridge reads the sender's inbox, which
 * never consumes mail, instead of a consuming `orchestration check`.
 *
 * Pure: no process I/O.
 */

import { createHash } from 'node:crypto';

export const ASK_BOT_POLL_MS = 1_500;
export const ASK_BOT_INBOX_LIMIT = 50;
const MAX_SUBJECT_CHARS = 80;

/** "Orky" or "bot:Orky" → "Orky". */
export function normalizeBotName(raw) {
  return String(raw ?? '').trim().replace(/^bot:/i, '').trim();
}

/** Orca's --retry-request UUID for a client requestId, stable across bridge restarts. */
export function botAskRetryRequestId({ clientKey, bot, requestId }) {
  const h = createHash('sha256')
    .update(`orca-mcp:ask_bot\0${clientKey}\0${normalizeBotName(bot).toLowerCase()}\0${requestId}`, 'utf8')
    .digest('hex');
  const variant = ((parseInt(h[16], 16) & 0x3) | 0x8).toString(16);
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-5${h.slice(13, 16)}-${variant}${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

export function defaultBotSubject(message) {
  const line = String(message ?? '').trim().split('\n')[0].trim();
  return line.length > MAX_SUBJECT_CHARS ? `${line.slice(0, MAX_SUBJECT_CHARS - 1)}…` : line;
}

/** argv for `orca orchestration send` (the bridge adds --from). */
export function buildBotQuestionArgv({ bot, message, subject, chat, retryRequest }) {
  const argv = [
    'orchestration', 'send',
    '--to', `bot:${normalizeBotName(bot)}`,
    '--type', 'question',
    `--subject=${String(subject ?? '').trim() || defaultBotSubject(message)}`,
    `--body=${String(message ?? '')}`,
  ];
  const c = String(chat ?? '').trim();
  if (c) argv.push('--chat', c);
  if (retryRequest) argv.push('--retry-request', retryRequest);
  argv.push('--json');
  return argv;
}

/** The sent message id from an `orchestration send --json` envelope result. */
export function askIdFromSendResult(result) {
  const id = result?.messageId;
  return typeof id === 'string' && id.startsWith('msg_') ? id : null;
}

/** Same linking rule Orca uses for bot answers: payload.requestId, else thread_id. */
export function requestIdOfMessage(m) {
  if (m?.payload) {
    try {
      const p = typeof m.payload === 'string' ? JSON.parse(m.payload) : m.payload;
      if (p && typeof p === 'object' && 'botAnswer' in p && typeof p.requestId === 'string') return p.requestId;
    } catch {
      /* not JSON: fall back to thread_id */
    }
  }
  return m?.thread_id ?? null;
}

function bySequence(a, b) {
  return (Number(a.sequence) || 0) - (Number(b.sequence) || 0)
    || String(a.created_at || '').localeCompare(String(b.created_at || ''));
}

/**
 * Replies to askId, oldest first, and a question the bot asks back: a
 * question linked to askId, sent from the ask's chat, or (the sender mailbox
 * is this client's own) sent from any bot chat since askedAt.
 */
export function findBotReplies(messages, { askId, chatHandle = null, askedAt = null }) {
  const rows = Array.isArray(messages) ? messages.filter((m) => m && m.id && m.id !== askId) : [];
  const linked = rows.filter((m) => requestIdOfMessage(m) === askId).sort(bySequence);
  const fromAskChat = (m) => (chatHandle
    ? m.from_handle === chatHandle
    : Boolean(askedAt) && /^orca_session_id:/.test(m.from_handle || '') && String(m.created_at || '') >= askedAt);
  const questions = rows
    .filter((m) => m.type === 'question' && (requestIdOfMessage(m) === askId || fromAskChat(m)))
    .sort(bySequence);
  const answers = linked.filter((m) => m.type !== 'question');
  return { answers, question: questions[questions.length - 1] || null };
}

function replyView(m) {
  return {
    id: m.id,
    type: m.type,
    from: m.from_handle ?? m.from ?? null,
    at: m.created_at ?? null,
    body: m.body ?? '',
  };
}

/** True when `terminal show` says the tab is gone, so mail can no longer reach it. */
export function terminalGone(described) {
  const env = described?.envelope;
  if (env && env.ok === false) return /not_found|no_such|unknown_terminal/i.test(String(env.error?.code || ''));
  const t = env?.result?.terminal;
  if (!t) return false;
  return t.connected === false || t.orphaned === true || Boolean(t.exitCause);
}

/**
 * The bot chat an ask landed in, from `bot chats --json` rows: the one whose
 * last ask came from the asker, else the chat named at send time, else Home.
 */
export function findAskChat(chats, { askerHandle = null, chatId = null } = {}) {
  const rows = Array.isArray(chats) ? chats : [];
  const asker = String(askerHandle || '').toUpperCase();
  return (asker && rows.find((c) => String(c.lastAsked || '').toUpperCase().includes(asker)))
    || (chatId && rows.find((c) => c.id === chatId))
    || rows.find((c) => c.home)
    || null;
}

/**
 * Tool result. The first key is what a voice client reads aloud.
 * status: answered | question | waiting | undelivered
 */
export function botAskResult({ bot, askId, chatId = null, requestId = null, replies, waitedMs, lostChat = undefined }) {
  const common = {
    bot,
    askId,
    ...(chatId ? { chatId } : {}),
    ...(requestId ? { requestId } : {}),
    waited_ms: waitedMs,
  };
  const { answers, question } = replies;
  const lastAnswer = answers[answers.length - 1];
  if (question && (!lastAnswer || bySequence(question, lastAnswer) > 0)) {
    return {
      text: question.body ?? '',
      status: 'question',
      ...common,
      question: replyView(question),
      answers: answers.map(replyView),
      next: {
        action: 'cli',
        detail: `${bot} asks you something. Answer with orca{action:"cli",args:["orchestration","reply","--id","${question.id}","--body","<answer>","--json"]}, then call ask_bot again with askId to wait for its answer.`,
      },
    };
  }
  if (lastAnswer) {
    return {
      text: lastAnswer.body ?? '',
      status: 'answered',
      ...common,
      answers: answers.map(replyView),
    };
  }
  if (lostChat !== undefined) {
    const said = String(lostChat?.lastSaid || '').trim();
    return {
      text: `The tab this question was sent from was closed, so ${bot}'s answer cannot come back here.`
        + (said ? ` The last thing ${bot} said in that chat starts: "${said}…"` : ''),
      status: 'undelivered',
      ...common,
      ...(lostChat ? { chat: { id: lostChat.id, title: lostChat.title, lastSaid: lostChat.lastSaid ?? null } } : {}),
      next: {
        action: 'ask_bot',
        detail: lostChat
          ? `To get the full answer here, call ask_bot with bot "${bot}", chat "${lostChat.id}" and a message asking it to repeat its last answer in full.`
          : `Ask ${bot} again; the earlier question cannot be answered here any more.`,
      },
    };
  }
  return {
    text: `${bot} has not answered yet.`,
    status: 'waiting',
    ...common,
    next: {
      action: 'ask_bot',
      detail: `Call ask_bot again with askId "${askId}" (no message) to keep waiting; the question is not sent again.`,
    },
  };
}
