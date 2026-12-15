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
