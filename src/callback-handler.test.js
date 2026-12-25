/**
 * @module callback-handler.test
 * @role 驗證審核按鈕只會套用該則訊息的提案，不會誤用最新的那一筆
 * @when-to-modify 調整 callback-handler 的 PATCH_* 分支或送審訊息按鈕時
 *
 * 執行：node src/callback-handler.test.js（不連網、不部署、不讀寫真實 memory/）
 */
'use strict';
const test   = require('node:test');
const assert = require('node:assert');
const CallbackHandler = require('./callback-handler');
const PatchExecutor   = require('./autonomy/actions/reflect-patch-executor');

const A = { id: 'pp_1_aaaa', status: 'pending', testFile: 'a.test', target: '/a.js', name: 'a.js', description: 'A' };
const B = { id: 'pp_2_bbbb', status: 'pending', testFile: 'b.test', target: '/b.js', name: 'b.js', description: 'B' };
const DONE = { ...A, id: 'pp_3_cccc', status: 'deployed' };
const latestB = () => ({ path: B.testFile, target: B.target, name: B.name, description: B.description, pendingId: B.id, proposedTs: 'T' });

async function press(actionData, globalPatch, isAdmin = true) {
    global.pendingPatch = globalPatch;
    const used = [], replies = [];
    const record = kind => async () => { used.push([kind, global.pendingPatch]); };
    const handler = new CallbackHandler({ deployActions: {
        pendingPatches: { getById: id => [A, B, DONE].find(p => p.id === id) || null },
        deploy: record('deploy'), drop: record('drop'),
    } });
    await handler.handle({ isAdmin, platform: 'discord', reply: async m => { replies.push(m); } }, actionData);
    return { used, replies };
}

for (const [action, kind] of [['PATCH_DEPLOY', 'deploy'], ['PATCH_DROP', 'drop']]) {
    test(`${action}：按舊訊息只動該提案，不動最新的`, async () => {
        const { used } = await press(`${action}:${A.id}`, latestB());
        assert.strictEqual(used.length, 1);
        assert.strictEqual(used[0][0], kind);
        assert.strictEqual(used[0][1].pendingId, A.id);
    });
    test(`${action}：提案已處理、不存在或編號為空時不動作並回覆`, async () => {
        for (const id of [DONE.id, 'pp_9_none', '']) {
            const { used, replies } = await press(`${action}:${id}`, latestB());
            assert.strictEqual(used.length, 0, `id=${id}`);
            assert.strictEqual(replies.length, 1);
        }
    });
    test(`${action}：修正前送出的無編號按鈕不動最新提案，提示用 /lp`, async () => {
        for (const g of [latestB(), null]) {
            const { used, replies } = await press(action, g);
            assert.strictEqual(used.length, 0);
            assert.match(replies[0], /\/lp/);
        }
    });
    test(`${action}：/patch 指令的提案沒有編號，仍可操作`, async () => {
        const { used } = await press(action, { path: 'x', target: '/index.js', name: 'index.js', description: 'X' });
        assert.strictEqual(used.length, 1);
    });
}

test('按最新提案時保留 proposedTs，供回饋對應原提案', async () => {
    const { used } = await press(`PATCH_DEPLOY:${B.id}`, latestB());
    assert.strictEqual(used[0][1].proposedTs, 'T');
});
test('非管理者按下無作用', async () => {
    const { used } = await press(`PATCH_DEPLOY:${A.id}`, latestB(), false);
    assert.strictEqual(used.length, 0);
});

async function sentButtons(PendingPatches) {
    let options = null;
    const ex = new PatchExecutor({
        journal: { append() {} }, decision: {}, config: {}, PendingPatches,
        notifier: { sendToAdmin: async (_m, o) => { options = o; return true; } },
    });
    await ex.sendForReview({ target_node: 'X.y', replace: 'z' }, '/nonexistent/t', '/nonexistent/a.js', 'a.js', 'fix', 'f', null);
    return options.tgOptions.reply_markup.inline_keyboard[0].map(b => b.callback_data);
}
test('送審訊息的按鈕帶有該提案編號，且不超過 Telegram 64 bytes 上限', async () => {
    const data = await sentButtons({ add: () => 'pp_1776172509865_abcd' });
    assert.deepStrictEqual(data, ['PATCH_DEPLOY:pp_1776172509865_abcd', 'PATCH_DROP:pp_1776172509865_abcd']);
    data.forEach(d => assert.ok(Buffer.byteLength(d) <= 64));
});
test('沒有待審清單時退回無編號按鈕', async () => {
    assert.deepStrictEqual(await sentButtons(null), ['PATCH_DEPLOY', 'PATCH_DROP']);
});
