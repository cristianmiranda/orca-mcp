import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  normalizeBotName,
  botAskRetryRequestId,
  defaultBotSubject,
  buildBotMailArgv,
  askIdFromSendResult,
  requestIdOfMessage,
  findBotReplies,
  pickBotReply,
  botAskResult,
  terminalGone,
  findAskChat,
  botNewsCandidates,
  newsNeedsAllChats,
  newsBots,
  indexBotChats,
  botNewsEntries,
  botNewsResult,
  itemQuestions,
  needsYouEntry,
  pendingResult,
  itemAnswerBody,
} from './bot-ask.mjs';
import { evaluateCliArgv, matchBotSendForm } from './cli-policy.mjs';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// Shapes recorded from Orca 1.4.310 (orchestration send / inbox --full --json).
const RECEIPT = { messageId: 'msg_34be524e0f7a', next: 'Orky answers you by mail, which wakes you; …' };
const ANSWER = {
  id: 'msg_535e2acd4134',
  from_handle: 'orca_session_id:b0a6cbc8-b986-46b5-b2ca-c6db7116f678',
  to_handle: 'term_coord',
  type: 'status',
  thread_id: 'msg_34be524e0f7a',
  payload: JSON.stringify({ requestId: 'msg_34be524e0f7a', botAnswer: { from: 'Orky', answers: 'your question' } }),
  sequence: 426,
  created_at: '2026-12-15T19:46:54Z',
  body: 'pong',
};
const OTHER = { id: 'msg_other', from_handle: 'dispatch:ctx_1', type: 'worker_done', thread_id: null, sequence: 400, created_at: '2026-12-15T19:40:00Z', body: 'done' };

describe('ask_bot helpers', () => {
  it('normalizeBotName accepts a bare name or a bot: address', () => {
    assert.equal(normalizeBotName('Orky'), 'Orky');
    assert.equal(normalizeBotName(' bot:Orky '), 'Orky');
    assert.equal(normalizeBotName(''), '');
  });

  it('retry request id is a stable UUID per client, bot and requestId', () => {
    const a = botAskRetryRequestId({ clientKey: 'master', bot: 'Orky', requestId: 'r1' });
    assert.match(a, UUID_RE);
    assert.equal(a, botAskRetryRequestId({ clientKey: 'master', bot: 'bot:orky', requestId: 'r1' }));
    assert.notEqual(a, botAskRetryRequestId({ clientKey: 'oauth:x', bot: 'Orky', requestId: 'r1' }));
    assert.notEqual(a, botAskRetryRequestId({ clientKey: 'master', bot: 'Boss', requestId: 'r1' }));
    assert.notEqual(a, botAskRetryRequestId({ clientKey: 'master', bot: 'Orky', requestId: 'r2' }));
  });

  it('default subject is the first line, shortened', () => {
    assert.equal(defaultBotSubject('Hi there\nmore'), 'Hi there');
    assert.equal(defaultBotSubject('x'.repeat(200)).length, 80);
  });

  it('the question argv passes the bot-mail form without admin', () => {
    const argv = buildBotMailArgv({
      bot: 'Orky',
      message: '-starts with a dash\nand has two lines',
      chat: 'new',
      retryRequest: botAskRetryRequestId({ clientKey: 'master', bot: 'Orky', requestId: 'r1' }),
    });
    assert.deepEqual(argv.slice(0, 6), ['orchestration', 'send', '--to', 'bot:Orky', '--type', 'question']);
    assert.ok(argv.includes('--chat') && argv.includes('new'));
    assert.equal(matchBotSendForm(argv)?.matched, true);
    const r = evaluateCliArgv(argv, { hardening: true, admin: false });
    assert.equal(r.decision, 'allow', JSON.stringify(r.rejection));
  });

  it('askIdFromSendResult reads messageId from the receipt', () => {
    assert.equal(askIdFromSendResult(RECEIPT), 'msg_34be524e0f7a');
    assert.equal(askIdFromSendResult({}), null);
    assert.equal(askIdFromSendResult({ messageId: 'nope' }), null);
  });

  it('requestIdOfMessage follows Orca: payload.requestId for bot answers, else thread_id', () => {
    assert.equal(requestIdOfMessage(ANSWER), 'msg_34be524e0f7a');
    assert.equal(requestIdOfMessage({ thread_id: 'msg_t', payload: '{"taskId":"t"}' }), 'msg_t');
    assert.equal(requestIdOfMessage({ thread_id: null, payload: 'not json' }), null);
  });

  it('finds the linked answer and ignores unrelated mail', () => {
    const r = findBotReplies([OTHER, ANSWER], { askId: 'msg_34be524e0f7a' });
    assert.deepEqual(r.answers.map((m) => m.id), ['msg_535e2acd4134']);
    assert.equal(r.question, null);
    assert.deepEqual(findBotReplies([OTHER], { askId: 'msg_34be524e0f7a' }).answers, []);
  });

  it('finds a question the bot asks back: linked, from the ask chat, or from a bot chat since the ask', () => {
    const q = { id: 'msg_q', type: 'question', from_handle: 'orca_session_id:chat1', thread_id: 'msg_q', sequence: 500, created_at: '2026-12-15T20:00:05Z', body: 'Which repo?' };
    assert.equal(findBotReplies([q], { askId: 'msg_a' }).question, null);
    assert.equal(findBotReplies([q], { askId: 'msg_a', chatHandle: 'orca_session_id:chat1' }).question?.id, 'msg_q');
    assert.equal(findBotReplies([q], { askId: 'msg_a', chatHandle: 'orca_session_id:other' }).question, null);
    assert.equal(findBotReplies([q], { askId: 'msg_a', askedAt: '2026-12-15T20:00:00Z' }).question?.id, 'msg_q');
    assert.equal(findBotReplies([q], { askId: 'msg_a', askedAt: '2026-12-15T20:01:00Z' }).question, null);
    const linked = { ...q, from_handle: 'term_x', payload: JSON.stringify({ requestId: 'msg_a', botAnswer: {} }) };
    assert.equal(findBotReplies([linked], { askId: 'msg_a' }).question?.id, 'msg_q');
  });

  it('result puts the text to read aloud first', () => {
    const answered = botAskResult({ bot: 'Orky', askId: 'msg_a', replies: { answers: [ANSWER], question: null }, waitedMs: 5 });
    assert.equal(Object.keys(answered)[0], 'text');
    assert.equal(answered.text, 'pong');
    assert.equal(answered.status, 'answered');
    assert.notEqual(answered.ok, false);

    const waiting = botAskResult({ bot: 'Orky', askId: 'msg_a', replies: { answers: [], question: null }, waitedMs: 45000 });
    assert.equal(Object.keys(waiting)[0], 'text');
    assert.equal(waiting.status, 'waiting');
    assert.equal(waiting.askId, 'msg_a');
    assert.equal(waiting.next.action, 'ask_bot');
    assert.notEqual(waiting.ok, false, 'waiting is a checkpoint, never an error');

    const q = { id: 'msg_q', type: 'question', from_handle: 'orca_session_id:c', sequence: 900, body: 'Which repo?' };
    const asked = botAskResult({ bot: 'Orky', askId: 'msg_a', replies: { answers: [ANSWER], question: q }, waitedMs: 1 });
    assert.equal(asked.status, 'question');
    assert.equal(asked.text, 'Which repo?');
    assert.match(asked.next.detail, /orchestration","reply","--id","msg_q"/);
  });
});

describe('ask_bot leaves later replies for news', () => {
  const PING = { ...ANSWER, id: 'msg_ping', sequence: 427, body: 'ping' };
  const Q = { id: 'msg_q', type: 'question', sequence: 428, body: 'Which repo?' };

  it('reports the oldest reply not shown yet and counts the newer ones', () => {
    const first = pickBotReply({ answers: [PING, ANSWER], questions: [] });
    assert.deepEqual(first.replies.answers.map((m) => m.body), ['pong']);
    assert.equal(first.later, 1);
    const r = botAskResult({ bot: 'Orky', askId: 'msg_a', replies: first.replies, later: first.later, waitedMs: 1 });
    assert.equal(r.text, 'pong');
    assert.equal(r.later, 1);
    assert.equal(r.next.action, 'news');

    const next = pickBotReply({ answers: [ANSWER, PING], questions: [Q] }, new Set([ANSWER.id]));
    assert.equal(next.replies.answers.at(-1).body, 'ping');
    assert.equal(next.later, 1);
    const all = pickBotReply({ answers: [ANSWER, PING], questions: [Q] }, new Set([ANSWER.id, PING.id, Q.id]));
    assert.equal(all.replies.question.id, 'msg_q', 'everything shown: the newest again');
    assert.equal(all.later, 0);
    assert.deepEqual(pickBotReply({ answers: [], questions: [] }), { replies: { answers: [], question: null }, later: 0 });
  });
});

describe('ask_bot when the asking tab is gone', () => {
  it('terminalGone reads terminal show', () => {
    const shown = (terminal) => ({ envelope: { ok: true, result: { terminal } } });
    assert.equal(terminalGone(shown({ connected: true, writable: true, orphaned: false })), false);
    assert.equal(terminalGone(shown({ connected: false, orphaned: true, exitCause: { kind: 'operator_close' } })), true);
    assert.equal(terminalGone({ envelope: { ok: false, error: { code: 'terminal_not_found' } } }), true);
    assert.equal(terminalGone({ envelope: { ok: false, error: { code: 'runtime_unavailable' } } }), false, 'Orca down is not a closed tab');
    assert.equal(terminalGone({}), false);
  });

  it('findAskChat prefers the chat whose last ask came from the asker, then the named chat, then Home', () => {
    const chats = [
      { id: 'home', home: true, lastAsked: 'something else' },
      { id: 'c1', lastAsked: '──── From: TERM_ABC (term_abc) (question) ──── Subject: x' },
      { id: 'c2', lastAsked: 'other' },
    ];
    assert.equal(findAskChat(chats, { askerHandle: 'term_abc' }).id, 'c1');
    assert.equal(findAskChat(chats, { askerHandle: 'term_zzz', chatId: 'c2' }).id, 'c2');
    assert.equal(findAskChat(chats, { askerHandle: 'term_zzz' }).id, 'home');
    assert.equal(findAskChat([], {}), null);
  });

  it('result says undelivered, quotes what the bot said, and offers a re-ask in that chat', () => {
    const r = botAskResult({
      bot: 'Laramie', askId: 'msg_a', replies: { answers: [], question: null }, waitedMs: 3,
      lostChat: { id: 'chat-1', title: 'Home', lastSaid: 'No pude devolverle el análisis' },
    });
    assert.equal(Object.keys(r)[0], 'text');
    assert.equal(r.status, 'undelivered');
    assert.notEqual(r.ok, false);
    assert.match(r.text, /No pude devolverle el análisis/);
    assert.equal(r.chat.id, 'chat-1');
    assert.match(r.next.detail, /chat "chat-1"/);
    const bare = botAskResult({ bot: 'Laramie', askId: 'msg_a', replies: { answers: [], question: null }, waitedMs: 3, lostChat: null });
    assert.equal(bare.status, 'undelivered');
  });

  it('an answer that did arrive wins over a closed tab', () => {
    const r = botAskResult({ bot: 'Orky', askId: 'msg_34be524e0f7a', replies: { answers: [ANSWER], question: null }, waitedMs: 1, lostChat: null });
    assert.equal(r.status, 'answered');
  });
});

// Shapes recorded from Orca 1.4.310 (bot item list --status needs-you --json).
const ITEM = {
  number: 138,
  owner: { name: 'BriteCore' },
  title: 'Destrabar BC-28584',
  status: 'needs_you',
  chat: { id: 'chat-138', title: 'Ayudame a destrabar' },
  question: {
    eventId: 'e1405',
    text: 'QA remota bloqueada.\n\n¿Lo gestionás vos o pausamos?',
    gist: 'QA remota bloqueada.',
    decisions: [{
      question: '¿Lo gestionás vos o pausamos?',
      replies: [{ label: 'Lo gestiono yo', recommended: true }, { label: 'Pausar QA remota', recommended: false }],
    }],
  },
};

describe('news', () => {
  const LATER = { ...ANSWER, id: 'msg_later', sequence: 430, created_at: '2026-12-15T19:47:30Z', body: 'ping' };
  const BACK = { id: 'msg_back', type: 'question', from_handle: 'orca_session_id:chat-x', thread_id: 'msg_back', sequence: 431, created_at: '2026-12-15T19:48:00Z', body: 'Which repo?' };
  const WORKER = { id: 'msg_w', type: 'status', from_handle: 'orca_session_id:worker-session', sequence: 432, created_at: '2026-12-15T19:49:00Z', body: 'worker note' };

  it('candidates: bot mail not shown yet and recent enough, oldest first', () => {
    const rows = [WORKER, LATER, OTHER, BACK, ANSWER];
    const c = botNewsCandidates(rows, { shown: new Set(['msg_535e2acd4134']), since: '2026-12-15T19:00:00Z' });
    assert.deepEqual(c.map((m) => m.id), ['msg_later', 'msg_back', 'msg_w']);
    assert.deepEqual(botNewsCandidates(rows, { since: '2026-12-15T19:48:30Z' }).map((m) => m.id), ['msg_w']);
    assert.equal(newsNeedsAllChats([LATER]), false);
    assert.equal(newsNeedsAllChats([LATER, BACK]), true);
    assert.deepEqual(newsBots([LATER, BACK]), ['Orky']);
  });

  it('entries name the bot, chat and ask; mail from no bot chat is left out', () => {
    const index = indexBotChats({
      Orky: [{ id: 'b0a6cbc8-b986-46b5-b2ca-c6db7116f678', title: 'Health check' }],
      Boss: [{ id: 'chat-x', title: 'Home' }],
    });
    const entries = botNewsEntries([LATER, BACK, WORKER], index);
    assert.deepEqual(entries.map((e) => [e.id, e.bot, e.chat, e.askId]), [
      ['msg_later', 'Orky', 'Health check', 'msg_34be524e0f7a'],
      ['msg_back', 'Boss', 'Home', null],
    ]);
    assert.equal(Object.keys(entries[0])[0], 'text');
    assert.equal(entries[0].at, '2026-12-15T19:47:30Z');

    const r = botNewsResult(entries);
    assert.equal(Object.keys(r)[0], 'text');
    assert.equal(r.status, 'news');
    assert.equal(r.text, 'Orky (Health check): ping\n\nBoss (Home): Which repo?');
    assert.match(r.next.detail, /"--id","msg_back"/);
    assert.deepEqual(botNewsResult([]), { text: 'No new messages from your bots.', status: 'none', count: 0, entries: [] });
  });
});

describe('Needs-you items', () => {
  it('lists each question with its options, recommended one marked', () => {
    assert.deepEqual(itemQuestions(ITEM), [{ question: '¿Lo gestionás vos o pausamos?', options: ['Lo gestiono yo (recommended)', 'Pausar QA remota'] }]);
    assert.deepEqual(itemQuestions({ question: { gist: 'Merge it?' } }), [{ question: 'Merge it?', options: [] }]);
    assert.deepEqual(itemQuestions({}), []);
  });

  it('pending reads aloud bot, item, title, question and options', () => {
    const r = pendingResult([needsYouEntry('BriteCore', ITEM)]);
    assert.equal(Object.keys(r)[0], 'text');
    assert.equal(r.status, 'needs_you');
    assert.equal(r.text, 'BriteCore item 138, Destrabar BC-28584: ¿Lo gestionás vos o pausamos? Options: Lo gestiono yo (recommended), Pausar QA remota.');
    assert.equal(r.items[0].item, 138);
    assert.equal(r.items[0].chatId, 'chat-138');
    assert.equal(r.next.action, 'answer_item');
    const none = pendingResult([], [{ bot: 'Boss', error: 'x' }]);
    assert.equal(none.text, 'Nothing needs you.');
    assert.equal(none.errors.length, 1);
  });

  it('the answer is a handoff on the item that quotes the question, allowed without admin', () => {
    const body = itemAnswerBody({ item: 138, title: ITEM.title, questions: itemQuestions(ITEM), answer: 'Pausar QA remota' });
    assert.match(body, /owner's answer to the open question on item #138 \(Destrabar BC-28584\)/);
    assert.match(body, /Question: "¿Lo gestionás vos o pausamos\?"/);
    assert.match(body, /Answer: Pausar QA remota$/);
    const argv = buildBotMailArgv({ bot: 'BriteCore', type: 'handoff', item: 138, subject: "Owner's answer on item #138", message: body });
    assert.deepEqual(argv.slice(0, 6), ['orchestration', 'send', '--to', 'bot:BriteCore', '--type', 'handoff']);
    assert.equal(argv[argv.indexOf('--item') + 1], '138');
    assert.equal(evaluateCliArgv(argv, { hardening: true, admin: false }).decision, 'allow');
  });
});
