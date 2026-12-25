/**
 * @module golem-inputs.test
 * @role 驗證自主行動「看得到真正的失敗原因」：日誌理由、Moltbook 欄位、GitHub 狀態碼、退件期限
 * @when-to-modify 調整 reflect / analyst / moltbook-check / github-explore 的輸入處理時
 *
 * 執行：node src/autonomy/actions/golem-inputs.test.js
 * 不連網、不呼叫 LLM；在暫存資料夾執行，不讀寫真實 memory/。
 */
'use strict';
const test   = require('node:test');
const assert = require('node:assert');
const fs     = require('fs');
const os     = require('os');
const path   = require('path');
const https  = require('https');
const { EventEmitter } = require('events');
const { execFileSync } = require('child_process');

process.env.MOLTBOOK_API_KEY = 'test-only';
const ReflectAction   = require('./reflect');
const MoltbookCheck   = require('./moltbook-check');
const GitHubExplore   = require('./github-explore');
const AnalystRole     = require('../team/roles/analyst');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'golem-inputs-'));
process.chdir(TMP);
test.after(() => { process.chdir(os.tmpdir()); fs.rmSync(TMP, { recursive: true, force: true }); });

const daysAgo = n => new Date(Date.now() - n * 86400000).toISOString();

function fakeJournal(entries = []) {
    const written = [];
    return { written, append: e => written.push(e), readRecent: () => entries };
}

// ── 1. 反思看得到理由 ─────────────────────────────────────────
async function contextFor(entries) {
    const action = new ReflectAction({ journal: fakeJournal(entries) });
    let seen = null;
    action._runTeam = async ctx => { seen = ctx; return { success: true }; };
    await action.performSelfReflection();
    return seen;
}

test('reflect：決策的選擇與理由會進入上下文', async () => {
    const c = await contextFor([{ ts: daysAgo(0), action: 'decision', chosen: 'rest', reason: '深夜不打擾' }]);
    assert.match(c, /\] decision: .*rest.*深夜不打擾/);
});
test('reflect：缺少的欄位與錯誤訊息會進入上下文', async () => {
    const c = await contextFor([
        { ts: daysAgo(0), action: 'moltbook_check', outcome: 'api_schema_mismatch', missing_keys: ['your_direct_messages'] },
        { ts: daysAgo(0), action: 'github_explore', outcome: 'error', error: 'HTTP 401' },
    ]);
    assert.match(c, /moltbook_check: api_schema_mismatch.*your_direct_messages/);
    assert.match(c, /github_explore: error.*HTTP 401/);
});
test('reflect：理由是物件時不會變成 [object Object]，換行會壓平，過長會截斷', async () => {
    const c = await contextFor([
        { ts: daysAgo(0), action: 'decision', chosen: 'digest', reason: { why: '整理\n經驗' } },
        { ts: daysAgo(0), action: 'decision', chosen: 'rest', reason: '長'.repeat(5000) },
        { ts: daysAgo(0), action: 'decision', chosen: 'rest', reason: '第一行\n第二行' },
    ]);
    assert.ok(!c.includes('[object Object]'));
    assert.match(c, /整理/);
    assert.strictEqual(c.split('\n').length, 3);
    assert.ok(c.length < 1500, `長度 ${c.length}`);
});
test('reflect：空值、空字串、空陣列不留多餘文字；0 筆維持 (無)', async () => {
    const c = await contextFor([{ ts: daysAgo(0), action: 'rest', outcome: 'ok', reason: null, error: '', missing_keys: [] }]);
    assert.match(c, /\] rest: ok$/);
    assert.strictEqual(await contextFor([]), '(無)');
});

// ── 2. Moltbook 缺私訊欄位仍繼續 ─────────────────────────────
async function runMoltbook(home) {
    const journal = fakeJournal();
    const sent = [];
    const a = new MoltbookCheck({
        journal,
        notifier: { sendToAdmin: async m => { sent.push(m); return true; } },
        decision: { callLLM: async () => ({ text: '{"upvotes":[],"comments":[],"dm_replies":[]}' }) },
    });
    a.client = { get: async p => (p === '/home' ? { success: true, ...home } : { success: false, error: 'stub' }) };
    a.executor = { execute: async () => ({ upvoted: 0, commented: 0, dm_replied: 0 }) };
    const result = await a.run();
    return { result, sent, outcomes: journal.written.map(e => e.outcome) };
}
test('moltbook：只缺 your_direct_messages 時當作 0 封並完成巡查', async () => {
    const r = await runMoltbook({ activity_on_your_posts: [], quick_links: {} });
    assert.strictEqual(r.result.success, true);
    assert.deepStrictEqual(r.outcomes, ['completed']);
    assert.strictEqual(r.sent.length, 0);
});
test('moltbook：欄位齊全照常完成', async () => {
    const r = await runMoltbook({ activity_on_your_posts: [], quick_links: {}, your_direct_messages: { unread_message_count: 2 } });
    assert.deepStrictEqual(r.outcomes, ['completed']);
});
test('moltbook：缺其他必要欄位仍停止並通知', async () => {
    const r = await runMoltbook({ quick_links: {} });
    assert.strictEqual(r.result.reason, 'api_schema_mismatch');
    assert.strictEqual(r.sent.length, 1);
    assert.match(r.sent[0], /activity_on_your_posts/);
});

// ── 3. GitHub 失敗不再記成沒有結果 ───────────────────────────
async function runGitHub(statusCode, body) {
    const journal = fakeJournal();
    const a = new GitHubExplore({
        journal, notifier: {}, config: {},
        decision: { loadAutonomyConfig: () => ({ actions: {} }) },
    });
    const original = https.get;
    https.get = (url, opts, cb) => {
        const res = Object.assign(new EventEmitter(), { statusCode, headers: {} });
        setImmediate(() => { cb(res); res.emit('data', body); res.emit('end'); });
        return new EventEmitter();
    };
    try { await a.performGitHubExplore(); } finally { https.get = original; }
    return journal.written[0];
}
test('github：401 記成錯誤並帶狀態碼', async () => {
    const e = await runGitHub(401, '{"message":"Bad credentials"}');
    assert.strictEqual(e.outcome, 'error');
    assert.match(e.error, /401/);
    assert.strictEqual(e.diagnosis, 'auth_failed');
});
test('github：500 與非 JSON 內容也帶狀態碼', async () => {
    const e = await runGitHub(502, '<html>Bad Gateway</html>');
    assert.strictEqual(e.outcome, 'error');
    assert.match(e.error, /502/);
});
test('github：限流仍判為 api_throttled（403 與 429）', async () => {
    for (const code of [403, 429]) {
        const e = await runGitHub(code, '{"message":"API rate limit exceeded"}');
        assert.strictEqual(e.diagnosis, 'api_throttled');
    }
});
test('github：200 且 0 筆才是 no_results', async () => {
    assert.strictEqual((await runGitHub(200, '{"total_count":0,"items":[]}')).outcome, 'no_results');
});

// ── 4. 退件有期限，git 紀錄有日期 ────────────────────────────
async function analystVars(patches) {
    fs.mkdirSync('memory', { recursive: true });
    fs.writeFileSync('memory/pending-patches.json', JSON.stringify(patches));
    let vars = null;
    const role = new AnalystRole({
        journal: fakeJournal(), notifier: {},
        decision: { readSoul: () => '', getProjectFileList: () => [] },
        loadPrompt: (_n, v) => { vars = v; return 'x'; },
    });
    await role._buildContext({});
    return vars;
}
const drop = (reason, droppedAt, extra = {}) => ({ status: 'dropped', proposalType: 'fix', target: 'a.js', dropReason: reason, droppedAt, ...extra });

test('analyst：超過 30 天的退件不再出現，近期的附日期', async () => {
    const recent = daysAgo(3);
    const v = await analystVars([drop('OLD', daysAgo(31)), drop('EDGE', daysAgo(29)), drop('NEW', recent)]);
    assert.ok(!v.PATCH_HISTORY.includes('OLD'));
    assert.match(v.PATCH_HISTORY, /EDGE/);
    assert.match(v.PATCH_HISTORY, new RegExp(`${recent.slice(0, 10)}.*NEW`));
});
test('analyst：沒有 droppedAt 用 createdAt；兩者都沒有或日期壞掉就略過', async () => {
    const v = await analystVars([
        drop('BYCREATED', undefined, { createdAt: daysAgo(2) }), drop('NODATE'), drop('BADDATE', 'oops'),
    ]);
    assert.match(v.PATCH_HISTORY, /BYCREATED/);
    assert.ok(!/NODATE|BADDATE/.test(v.PATCH_HISTORY));
});
test('analyst：全部過期或 0 筆時為 (無)', async () => {
    assert.strictEqual((await analystVars([drop('OLD', daysAgo(200))])).PATCH_HISTORY, '(無)');
    assert.strictEqual((await analystVars([])).PATCH_HISTORY, '(無)');
});
test('analyst：git 紀錄帶提交日期', async () => {
    const env = { ...process.env, GIT_AUTHOR_DATE: '2026-03-24T12:00:00Z', GIT_COMMITTER_DATE: '2026-03-24T12:00:00Z' };
    execFileSync('git', ['init', '-q'], { env });
    execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'fix: demo'], { env });
    assert.match((await analystVars([])).GIT_LOG, /2026-03-24.*fix: demo/);
});
