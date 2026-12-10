// Run with both repositories side by side and Node 24. Only loopback HTTP and synthetic users.
import assert from 'node:assert/strict';
import { access } from 'node:fs/promises';
import outfits from '../apps/miniprogram/utils/outfits.js';
import { once } from 'node:events';
import { createApp } from '../apps/api/src/app.ts';
import { GAME_ID, hash, secret } from '../apps/api/src/domain.ts';
import { MemoryStore, MemoryTickets, TestWeChat } from '../apps/api/tests/support/memory.ts';
import helpers from '../apps/miniprogram/tests/helpers.js';
import model from '../apps/miniprogram/components/workshop/model.js';
import { resultChallengeLabel } from '../../xin-hao-ji-xiu/pages/index/weekly-feedback.js';

const store = new MemoryStore();
const appId = 'wx-loop-test';
const user = await store.login(appId, 'test-player');
const mini = secret(), glasses = secret(), expiresAt = new Date(Date.now() + 3600000).toISOString();
await store.createSession({ kind: 'mini', hash: hash(mini), userId: user.id, agentDeviceId: null, expiresAt });
await store.updatePhone(user.id, '+8613800138000');
await store.bindDevice(user.id, hash('test-glasses'), { hash: hash(glasses), expiresAt });
const app = createApp({ store, tickets: new MemoryTickets(), wechat: new TestWeChat(), appId,
  publicOrigin: 'https://loop.test', adminPassword: secret() });
const server = app.listen(0, '127.0.0.1');
await once(server, 'listening');
try {
  const base = 'http://127.0.0.1:' + server.address().port + '/api/v1';
  async function send(token, path, body) {
    const reply = await fetch(base + path, {
      method: body === undefined ? 'GET' : 'POST',
      headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    const data = await reply.json();
    assert.equal(reply.status, 200, path + ' ' + (data.error?.code || ''));
    return data;
  }
  const api = helpers.load('utils/api.js', {
    './config': { GAME_ID },
    './request': { get: path => send(mini, path), post: (path, body) => send(mini, path, body) },
  });
  const initial = await api.growth();
  for (const item of initial.achievements) {
    const image = outfits.outfitSrc(item.id);
    assert.ok(image, 'Missing outfit mapping for ' + item.id);
    await access(new URL('../apps/miniprogram' + image, import.meta.url));
  }
  const { weekStartsAt } = initial;
  await api.setChallenge({ kind: 'boss', goal: 2, weekStartsAt });
  const result = { score: 14, attempted: 12, cleared: 12, bossCleared: 1, maxCombo: 12, perfects: 8, durationMs: 1000 };
  async function play() {
    const { runId } = await send(glasses, '/games/' + GAME_ID + '/runs', {});
    return send(glasses, '/runs/' + runId + '/result', result);
  }
  const first = await play();
  assert.match(resultChallengeLabel(first), /首领还差1个/);
  const replay = await send(glasses, '/runs/' + first.runId + '/result', result);
  assert.equal(replay.challenge.value, 1);
  const settled = await api.growth();
  const desk = model.display(settled);
  const receipt = model.receipt(settled, model.receipt(initial).saved);
  assert.match(receipt.recap, /首局.*19.*零件 \+2/);
  assert.match(receipt.breakdown, /冲分 14.*打卡 5/);
  assert.equal(model.receipt(await api.growth(), receipt.saved).fresh, false);
  assert.equal(desk.spare, 2);
  assert.equal(desk.challenge.done, false);
  const installed = await api.upgradeWorkshop('', 'S');
  assert.equal(model.display(installed).items[1].level, 1);
  const retained = model.receipt(installed, receipt.saved);
  assert.equal(retained.recap, receipt.recap);
  assert.equal(retained.fresh, false);
  await api.equipTitle('debut');
  const second = await play();
  assert.equal(second.weekly.improved, false);
  assert.match(resultChallengeLabel(second), /首领已达标/);
  const completed = await api.growth();
  assert.equal(model.display(completed).challenge.done, true);
  const next = model.receipt(completed, retained.saved);
  assert.match(next.recap, /新增 1 局.*14/);
  assert.doesNotMatch(next.recap + next.breakdown, /零件|打卡/);
  const board = await api.leaderboard('week', 'score', { includeSelf: true });
  assert.equal(board.window.start, weekStartsAt);
  assert.equal(board.me.title, '开机新鸭');
  assert.equal(board.me.outfit, 'debut');
  assert.equal(board.items[0].outfit, 'debut');
  await api.equipTitle(null);
  const plain = await api.leaderboard('week', 'score');
  assert.equal(plain.items[0].outfit, undefined);
  assert.equal(board.me.score, 14);
  const tape = model.cartridge((await api.cartridges()).items[0]);
  assert.equal(tape.runs, 2);
  assert.equal(tape.bossCleared, 2);
  // Replay a prior week with the same high score. Current-week tapes stay read-only.
  assert.equal(model.tapeGoal(completed, tape), null);
  const monday = new Date(Date.parse(tape.monday) - 7 * 86400000).toISOString().slice(0, 10);
  const target = model.tapeGoal(completed, { ...tape, monday });
  const choice = { kind: 'score', goal: target.goal, weekStartsAt, previous: { kind: 'boss', goal: 2 } };
  await api.setChallenge(choice);
  assert.equal((await api.setChallenge(choice)).challenge.goal, 15);
  await assert.rejects(api.setChallenge({ ...choice, goal: 16 }), /CHALLENGE_CHANGED/);
  assert.match(resultChallengeLabel(await play()), /周目标差1分/);
  await api.setChallenge({ kind: null, weekStartsAt });
  assert.equal(resultChallengeLabel(await play()), null);
  // Drive the actual wardrobe handler, API, glasses label and public outfit opt-in.
  let component, dialog;
  const local = new Map();
  helpers.load('components/workshop/index.js', {
    './model': model, '../../utils/api': api, '../../utils/home-tab': {},
    '../../utils/session': { load: () => ({ user, accessToken: mini }) },
    '../../utils/invites': { isPreview: () => false },
  }, { Component: value => { component = value; }, wx: {
    showModal: value => { dialog = value; }, getStorageSync: k => local.get(k),
    setStorageSync: (k, v) => local.set(k, v), removeStorageSync: k => local.delete(k),
  } });
  const room = { ...component.methods, live: true, data: { ...component.data, owner: user.id },
    setData(update) { Object.assign(this.data, update); }, triggerEvent() {} };
  const boss = { currentTarget: { dataset: { id: 'boss' } } };
  await room.refresh();
  room.toggleAlbum();
  room.inspectOutfit(boss);
  room.wish();
  assert.equal(room.data.portrait.remaining, 1);
  room.followOutfit(boss);
  assert.equal((await api.growth()).challenge, null);
  await dialog.success({ confirm: true });
  assert.equal(room.data.desk.challenge.goal, 5);
  assert.match(resultChallengeLabel(await play()), /首领已达标/);
  await room.refresh();
  assert.ok(room.data.portrait.date);
  assert.equal(room.data.desk.tracking, false);
  assert.equal((await api.leaderboard('week', 'score')).me.outfit, undefined);
  await room.equip(boss);
  assert.equal((await api.leaderboard('week', 'score')).me.outfit, 'boss');
  await store.unbindDevice(user.id, await store.session(hash(mini)));
  const unlinked = await api.me();
  assert.equal(unlinked.bound, false);
  assert.equal(unlinked.hasPublicOutfit, true);
  await assert.rejects(api.growth(), /GLASSES_BINDING_REQUIRED/);
  await assert.rejects(api.cartridges(), /GLASSES_BINDING_REQUIRED/);
  assert.deepEqual(await api.equipTitle(null), { titleId: null });
  assert.equal((await api.me()).hasPublicOutfit, undefined);
  assert.equal((await api.leaderboard('week', 'score')).me.outfit, undefined);
  console.log('PASS: unlink → private workshop locked → remove public outfit from score board');
  console.log('PASS: wish → confirmed outfit goal → glasses completion → unlock → voluntary public equip');
  console.log('PASS: mini goal → glasses progress → replay-safe growth receipt → upgrade/title → completion without a personal best → weekly board and cartridge → replace/cancel');
} finally {
  server.close();
  server.closeAllConnections();
}
