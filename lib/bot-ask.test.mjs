import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  normalizeBotName,
  botAskRetryRequestId,
  defaultBotSubject,
  buildBotQuestionArgv,
  askIdFromSendResult,
  requestIdOfMessage,
  findBotReplies,
  botAskResult,
  terminalGone,
  findAskChat,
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
    const argv = buildBotQuestionArgv({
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
