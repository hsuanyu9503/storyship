// 學生座號加入（2026-12：已移除強制全螢幕）
//   從正常學生入口（join.html?code=…）與教師入口操作。瀏覽器模擬：Playwright Chromium（headless）、觸控模擬、CDP 輸入法組字。
//   檢查：座號表單、加入、教師端各成員清單的座號；整個流程不請求全螢幕、不出現黑色遮罩；
//   03／04 打字（注音組字、選字、修改）、閱讀卡、重新整理、斷線、加入失敗、舊資料、重複座號、權限。
//   需要：setup_story_db.sh 的 sf_story 與對應 shim（PORT=8789）。
const { chromium } = require('playwright');
const { Pool } = require('pg');
const fs = require('fs');
const path = require('path');
const BASE = process.env.BASE || 'http://localhost:8789';
const SHOTS = process.env.SHOTS || path.join(__dirname, '.cache/seat-join');
const pg = new Pool({ connectionString: process.env.DATABASE_URL || 'postgres://postgres:pg@127.0.0.1/sf_story' });
let passed = 0; const fails = [];
const ok = (c, m) => { if (c) { passed++; console.log('ok -', m); } else { fails.push(m); console.log('FAIL -', m); } };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, ms = 12000) { const t = Date.now() + ms; while (Date.now() < t) { try { if (await fn()) return true; } catch { /* 重畫中 */ } await sleep(80); } return false; }
let ANON = '';
async function api(fn, args, token) {
  const r = await fetch(`${BASE}/rest/v1/rpc/${fn}`, { method: 'POST', headers: { 'Content-Type': 'application/json', apikey: ANON, Authorization: 'Bearer ' + (token || ANON) }, body: JSON.stringify(args) });
  const t = await r.text(); if (!r.ok) { const e = new Error(fn + ': ' + t); try { e.code = JSON.parse(t).message; } catch { /* */ } throw e; } return t ? JSON.parse(t) : null;
}
// 記錄頁面是否請求全螢幕（應為 0 次）
const SPY = () => {
  window.__fsRequests = 0;
  const wrap = (k) => { const o = Element.prototype[k]; if (o) Element.prototype[k] = function (...a) { window.__fsRequests++; return o.apply(this, a); }; };
  wrap('requestFullscreen'); wrap('webkitRequestFullscreen');
};

(async () => {
  fs.mkdirSync(SHOTS, { recursive: true });
  const browser = await chromium.launch();
  const errors = [];
  try {
    const cfg = await (await fetch(BASE + '/config.js')).text();
    ANON = (cfg.match(/SUPABASE_ANON_KEY:\s*'([^']*)'/) || [])[1] || '';
    const TT = (await (await fetch(`${BASE}/auth/v1/token?grant_type=password`, { method: 'POST', headers: { 'Content-Type': 'application/json', apikey: ANON },
      body: JSON.stringify({ email: process.env.E2E_EMAIL || 't1@example.com', password: process.env.E2E_PASSWORD || 'pass' }) })).json()).access_token;

    // ---------- 教師端：正常入口登入並建立場次 ----------
    const Tctx = await browser.newContext({ viewport: { width: 1366, height: 1024 } });
    const T = await Tctx.newPage(); T.on('pageerror', (e) => errors.push('teacher: ' + e.message));
    await T.goto(BASE + '/teacher.html');
    await T.fill('input[type=email]', process.env.E2E_EMAIL || 't1@example.com'); await T.fill('input[type=password]', process.env.E2E_PASSWORD || 'pass');
    await T.click('button[type=submit]');
    await T.waitForFunction(() => document.body.innerText.includes('建立教學場次'));
    await T.click('text=建立（六組）');
    await T.waitForFunction(() => document.body.innerText.includes('開放新學生加入'));
    const CODE = (await T.textContent('.code b')).trim();
    const SID = (await pg.query('select id from public.sessions where join_code = $1', [CODE])).rows[0].id;
    const rev = async () => Number((await pg.query('select rev from public.session_state where session_id = $1', [SID])).rows[0].rev);
    const stage = async (phase, proj) => { const r = await api('teacher_set_stage', { p_session: SID, p_phase: phase, p_sub: phase, p_projection: proj, p_expected_rev: await rev(), p_lock_unsubmitted: false }, TT); if (!r.ok) throw new Error(JSON.stringify(r)); };
    const seatOf = async (token) => (await pg.query("select seat_no from public.participants where session_id = $1 and token_hash = encode(sha256(convert_to($2, 'UTF8')), 'hex')", [SID, token])).rows[0]?.seat_no;
    const roster = () => T.evaluate(() => [...document.querySelectorAll('.roster-group')].map((g) => ({ g: g.querySelector('.roster-head b').textContent, seats: [...g.querySelectorAll('.seat')].map((x) => x.textContent) })));

    async function newStudent(init, vp = { width: 1024, height: 768 }) {
      const ctx = await browser.newContext({ viewport: vp, hasTouch: true });
      await ctx.addInitScript(SPY);
      if (init) await ctx.addInitScript(init);
      const p = await ctx.newPage(); p.on('pageerror', (e) => errors.push('student: ' + e.message));
      await p.goto(`${BASE}/join.html?code=${CODE}`);
      return p;
    }
    async function joinUI(p, seat, group) {
      await p.waitForSelector('.s-seat');
      await p.locator('.s-seat').fill(String(seat));
      await p.locator(`.s-group:has(.n:text-is("${group}"))`).tap();
      await p.locator('.s-join-go').tap();
      await p.locator('dialog.dialog button:has-text("確認加入")').tap();
    }
    const token = (p) => p.evaluate((c) => JSON.parse(localStorage.getItem('sf.token.' + c)), CODE);

    // 學生端狀態：是否在全螢幕、是否請求過全螢幕、是否有遮罩或全螢幕提示、焦點欄位的文字與游標
    const st = (p) => p.evaluate(() => {
      const a = document.activeElement;
      return { inFs: Boolean(document.fullscreenElement), requests: window.__fsRequests || 0,
        overlay: Boolean(document.querySelector('dialog.fsx, .fsx-note, .fsx-info, .fsr-box')),
        value: a && 'value' in a ? a.value : null, caret: a && 'selectionStart' in a ? a.selectionStart : null, marker: window.__marker || null };
    });

    // ======================================================================
    // 1. 座號表單：必填、格式錯誤保留輸入與已選組別；加入（不請求全螢幕）
    // ======================================================================
    const A = await newStudent();
    await A.waitForSelector('.s-seat');
    const seatAttrs = await A.evaluate(() => { const i = document.querySelector('.s-seat'); return { inputmode: i.inputMode, pattern: i.pattern, max: i.maxLength, label: document.querySelector('label[for=seat]').textContent }; });
    ok(seatAttrs.inputmode === 'numeric' && seatAttrs.pattern === '[0-9]*' && seatAttrs.max === 3 && seatAttrs.label.includes('座號'), `座號欄位：數字鍵盤提示、最多 3 位數、標籤「${seatAttrs.label}」`);
    await A.locator('.s-join-go').tap();
    let errs = await A.evaluate(() => [...document.querySelectorAll('.s-field-error:not([hidden])')].map((e) => e.textContent));
    ok(errs.includes('請先輸入座號。') && errs.includes('請選擇你的組別。') && !(await A.locator('dialog.dialog').count()), `空白：顯示「${errs.join('」「')}」，沒有送出`);
    await A.screenshot({ path: path.join(SHOTS, 'join-errors-1024x768.png') });
    await A.locator('.s-group:has(.n:text-is("2"))').tap();
    for (const [v, want] of [['3a', '座號只能填數字，例如 5。'], ['0', '座號請輸入 1～999 的整數，例如 5。'], ['-3', '座號只能填數字，例如 5。']]) {
      await A.locator('.s-seat').fill(v); await A.locator('.s-join-go').tap();
      const f = await A.evaluate(() => ({ seat: document.querySelector('.s-seat').value, g: [...document.querySelectorAll('.s-group[aria-pressed=true] .n')].map((x) => x.textContent).join(), err: document.querySelector('.s-field-error:not([hidden])')?.textContent }));
      ok(f.err === want && f.seat === v && f.g === '2', `座號「${v}」：${f.err}（輸入內容與已選第 2 組保留）`);
    }
    await A.locator('.s-seat').fill('１２');   // 全形數字也接受
    await A.locator('.s-join-go').tap();
    await A.waitForSelector('dialog.dialog');
    const dlgText = await A.textContent('dialog.dialog');
    ok(dlgText.includes('確認加入第 2 組') && dlgText.includes('座號 12 號'), `確認視窗：「${dlgText.replace(/\s+/g, ' ').trim()}」`);
    await A.locator('dialog.dialog button:has-text("確認加入")').tap();
    ok(await until(() => A.evaluate(() => document.body.innerText.includes('第 2 組・12 號'))), '加入後：學生端顯示「第 2 組・12 號」');
    let s = await st(A);
    ok(!s.inFs && s.requests === 0 && !s.overlay, '確認加入後：沒有請求全螢幕、沒有黑色遮罩或全螢幕提示');
    ok(await until(() => A.evaluate(() => document.body.innerText.includes('已進入探索模式，請等待老師開始') || document.body.innerText.includes('已加入第 2 組'))), '學生端顯示等待畫面');
    const tokA = await token(A);
    ok(await seatOf(tokA) === 12, '資料庫：座號 12 與學生紀錄一起保存');
    const B = await newStudent(); await joinUI(B, 5, 2);
    const C = await newStudent(); await joinUI(C, 7, 1);
    ok(await until(async () => { const r = await roster(); return r.find((x) => x.g === '第 2 組')?.seats.join() === '5 號,12 號' && r.find((x) => x.g === '第 1 組')?.seats.join() === '7 號'; }),
      '教師端連線管理：第 2 組「5 號、12 號」（依座號排序）、第 1 組「7 號」');
    ok(await T.evaluate(() => !document.querySelector('.fs-tag, .fs-alert') && !document.body.innerText.includes('全螢幕')), '教師端沒有全螢幕狀態標示或提醒');
    await T.screenshot({ path: path.join(SHOTS, 'teacher-roster-1366x1024.png'), fullPage: true });

    // ======================================================================
    // 2. 打字：03 分類名稱、04 分類名稱與共同特色（注音組字、選字、修改）——不會有全螢幕或遮罩打斷
    // ======================================================================
    await A.evaluate(() => { window.__marker = 'no-reload'; });
    const cdp = await A.context().newCDPSession(A);
    const ime = async (comp, commit) => { for (let i = 1; i <= comp.length; i++) { await cdp.send('Input.imeSetComposition', { text: comp.slice(0, i), selectionStart: i, selectionEnd: i }); await sleep(50); } await cdp.send('Input.insertText', { text: commit }); await sleep(80); };
    await stage('03', { screen: 'instruction' });
    await A.waitForSelector('.bd-add:not([hidden])', { timeout: 15000 });
    await A.locator('.bd-add:not([hidden])').tap(); await A.waitForSelector('.bd-cat .bd-name:visible');
    await A.locator('.bd-cat .bd-name:visible').first().tap();
    await ime('ㄇㄛˊ', '魔'); await ime('ㄈㄚˇ', '法'); await A.keyboard.press('ArrowLeft'); await ime('ㄉㄚˋ', '大');
    s = await st(A); ok(s.value === '魔大法' && s.caret === 2 && !s.overlay && s.requests === 0, `03 注音組字、選字、修改：「${s.value}」游標 ${s.caret}，沒有遮罩`);
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1024, height: 400, deviceScaleFactor: 1, mobile: false }); await sleep(400);
    await cdp.send('Emulation.clearDeviceMetricsOverride'); await sleep(200);
    s = await st(A); ok(s.value === '魔大法' && !s.overlay, '虛擬鍵盤（可視區域縮小）後：文字保留，沒有遮罩');
    await A.keyboard.press('Enter'); await sleep(900);
    ok(await until(async () => JSON.stringify((await pg.query("select data from public.personal_boards pb join public.participants p on p.id = pb.participant_id where p.session_id = $1 and p.seat_no = 12", [SID])).rows[0].data.categories.map((c) => c.name)) === '["魔大法"]'),
      '伺服器已保存分類名稱「魔大法」');
    // 閱讀卡
    await A.locator('.bd-left .sc-read').first().tap(); await A.waitForSelector('dialog.reader[open]');
    await A.locator('dialog.reader[open] .sr-front .sr-flip').tap();
    ok(await until(() => A.evaluate(() => document.querySelector('.sr-card')?.dataset.side === 'back'), 3000), '閱讀卡可開啟並翻到背面');
    await A.keyboard.press('Escape');
    await stage('04', { screen: 'instruction' });
    await A.waitForSelector('.gw-panel-body', { state: 'attached', timeout: 15000 });   // 等小組工作區（不是 03 的畫面）
    await A.waitForSelector('.bd-add:not([hidden])', { timeout: 15000 });
    await A.locator('.bd-add:not([hidden])').tap(); await A.waitForSelector('.bd-cat .bd-reason:visible'); await sleep(600);
    await A.locator('.bd-cat .bd-name:visible').first().tap(); await ime('ㄑㄧˊ', '奇'); await ime('ㄏㄨㄢˋ', '幻');
    await A.locator('.bd-cat .bd-reason:visible').first().tap(); await ime('ㄧㄡˇ', '有'); await ime('ㄇㄛˊ', '魔'); await A.keyboard.press('ArrowLeft'); await ime('ㄅㄨˋ', '不');
    s = await st(A); ok(s.value === '有不魔' && s.caret === 2 && !s.overlay, `04 共同特色：組字、選字、修改「${s.value}」游標 ${s.caret}，沒有遮罩`);
    await A.locator('.bd-col-title:visible').first().tap();
    ok(await until(async () => (await pg.query("select reason from public.group_categories gc join public.groups g on g.id = gc.group_id where g.session_id = $1 and g.number = 2 and gc.name = '奇幻'", [SID])).rows[0]?.reason === '有不魔'),
      '伺服器已保存 04 的分類名稱「奇幻」與共同特色「有不魔」');
    s = await st(A); ok(s.requests === 0 && !s.inFs && s.marker === 'no-reload', '整段操作都沒有請求全螢幕，頁面沒有重新載入');
    await A.screenshot({ path: path.join(SHOTS, 'group-04-1024x768.png') });

    // ======================================================================
    // 3. 重新整理、斷線重連：同一個座號，直接回到活動（沒有遮罩）
    // ======================================================================
    await A.reload();
    ok(await until(() => A.evaluate(() => Boolean(document.querySelector('.gw-panel-body')))), '重新整理：直接回到小組工作區');
    s = await st(A); ok(!s.overlay && s.requests === 0, '重新整理後沒有遮罩，也沒有請求全螢幕');
    ok(await seatOf(tokA) === 12, '重新整理後資料庫座號仍為 12');
    await A.context().setOffline(true); await sleep(2500);
    await A.context().setOffline(false);
    ok(await until(() => A.evaluate(() => document.querySelector('.netbar')?.hidden !== false), 15000), '斷線後重新連線：連線提示消失');
    await T.reload(); await T.waitForSelector('.roster-group', { timeout: 15000 });
    ok(await until(async () => (await roster()).find((x) => x.g === '第 2 組')?.seats.join() === '5 號,12 號'), '教師端重新整理後：第 2 組仍顯示「5 號、12 號」');

    // ======================================================================
    // 4. 加入失敗：保留座號與組別；重試成功
    // ======================================================================
    const D = await newStudent();
    await D.waitForSelector('.s-seat');
    await D.locator('.s-seat').fill('21'); await D.locator('.s-group:has(.n:text-is("3"))').tap();
    await D.locator('.s-join-go').tap();
    await D.context().setOffline(true);
    await D.locator('dialog.dialog button:has-text("確認加入")').tap();
    ok(await until(() => D.evaluate(() => document.body.innerText.includes('無法連線'))), '加入失敗（網路中斷）：顯示「無法連線」與重試');
    await D.context().setOffline(false);
    await D.locator('button:has-text("重試")').tap();
    await D.waitForSelector('.s-seat');
    let f = await D.evaluate(() => ({ seat: document.querySelector('.s-seat')?.value, g: [...document.querySelectorAll('.s-group[aria-pressed=true] .n')].map((x) => x.textContent).join() }));
    ok(f.seat === '21' && f.g === '3', `網路恢復後：保留座號「${f.seat}」與第 ${f.g} 組`);
    await api('teacher_update_session', { p_session: SID, p_join_open: false }, TT);
    await D.locator('.s-join-go').tap(); await D.locator('dialog.dialog button:has-text("確認加入")').tap();
    ok(await until(() => D.evaluate(() => document.body.innerText.includes('暫停加入'))), '加入失敗（老師暫停加入）：顯示原因');
    await api('teacher_update_session', { p_session: SID, p_join_open: true }, TT);
    await D.locator('button:has-text("重新檢查")').tap();
    await D.waitForSelector('.s-seat');
    f = await D.evaluate(() => ({ seat: document.querySelector('.s-seat')?.value, g: [...document.querySelectorAll('.s-group[aria-pressed=true] .n')].map((x) => x.textContent).join() }));
    ok(f.seat === '21' && f.g === '3', `重新開放後：保留座號「${f.seat}」與第 ${f.g} 組`);
    await D.locator('.s-join-go').tap(); await D.locator('dialog.dialog button:has-text("確認加入")').tap();
    ok(await until(async () => (await seatOf(await token(D))) === 21), '重試加入成功：座號 21 已保存');
    ok((await st(D)).requests === 0, '加入過程沒有請求全螢幕');

    // ======================================================================
    // 5. 舊資料（沒有座號）、重複座號、權限
    // ======================================================================
    await api('student_join', { p_code: CODE, p_token: 'f'.repeat(48), p_group_number: 6 });
    await api('student_join', { p_code: CODE, p_token: 'e'.repeat(48), p_group_number: 6, p_seat_no: 12 });
    ok(await until(async () => (await roster()).find((x) => x.g === '第 6 組')?.seats.join() === '12 號,未填座號（組內第 1 位）', 15000),
      '舊資料沒有座號：「未填座號（組內第 1 位）」；同場次重複座號照常加入');
    ok(!/undefined|null 號|NaN/.test(await T.evaluate(() => document.body.innerText)), '教師端沒有 undefined／null／NaN');
    await T.screenshot({ path: path.join(SHOTS, 'teacher-roster-legacy-1366x1024.png'), fullPage: true });
    let e1 = null; try { await api('student_join', { p_code: CODE, p_token: 'd'.repeat(48), p_group_number: 6, p_seat_no: 1000 }); } catch (e) { e1 = e.code; }
    ok(e1 === 'INVALID_SEAT', `伺服器也檢查座號範圍（1000 → ${e1}）`);
    const resumed = await api('student_join', { p_code: CODE, p_token: tokA, p_group_number: 5, p_seat_no: 99 });
    ok(resumed.resumed === true && resumed.seat_no === 12, '已加入的裝置再次加入：恢復原身分，座號仍為 12');
    const direct = await fetch(`${BASE}/rest/v1/participants?session_id=eq.${SID}`, { method: 'PATCH', headers: { 'Content-Type': 'application/json', apikey: ANON, Authorization: 'Bearer ' + ANON }, body: JSON.stringify({ seat_no: 1 }) });
    ok(!direct.ok, `學生不能直接修改座號（HTTP ${direct.status}）`);

    // ======================================================================
    // 6. 教師端其他成員清單：02 加入狀態、03 個人分類、04 小組進度
    // ======================================================================
    const seatsIn = (sel) => T.evaluate((q) => [...document.querySelectorAll(q)].map((c) => [...c.querySelectorAll('.seat-n')].map((x) => x.textContent).join('、')), sel);
    await stage('02', { screen: 'task' });
    ok(await until(async () => (await seatsIn('.ready-cell')).includes('5 號、12 號')), '教師端 02：各組加入狀態顯示座號（第 2 組「5 號、12 號」）');
    await T.screenshot({ path: path.join(SHOTS, 'teacher-02-1366x1024.png') });
    await stage('03', { screen: 'instruction' });
    await until(() => T.evaluate(() => Boolean(document.querySelector('.pp-row'))));
    await T.locator('.pp-row:has-text("第 2 組")').click();
    ok(await until(() => T.evaluate(() => [...document.querySelectorAll('.pp-people tbody tr td:first-child')].map((x) => x.textContent).join() === '5 號,12 號')), '教師端 03：第 2 組成員「5 號」「12 號」');
    await stage('04', { screen: 'instruction' });
    ok(await until(async () => (await seatsIn('.gp-members')).includes('5 號、12 號')), '教師端 04 小組進度：第 2 組「5 號、12 號」');
    await T.screenshot({ path: path.join(SHOTS, 'teacher-04-1366x1024.png') });
    ok(await T.evaluate(() => !document.querySelector('.fs-tag, .fs-alert')), '教師端各清單沒有全螢幕狀態');

    // ======================================================================
    // 7. 結束活動：學生端直接顯示結束畫面
    // ======================================================================
    await api('teacher_end_session', { p_session: SID }, TT);
    ok(await until(() => B.evaluate(() => document.querySelector('main')?.innerText.includes('每一種分類，都從觀察開始'))), '教師結束活動：學生端顯示結束畫面');
    ok(await B.evaluate(() => (window.__fsRequests || 0) === 0 && !document.fullscreenElement), '學生 5 號整堂課都沒有請求全螢幕');
    void C;
    ok(errors.length === 0, `頁面沒有 JavaScript 錯誤（${errors.join(' | ') || '無'}）`);
  } catch (e) { console.error(e.stack || e.message); fails.push('例外：' + e.message); }
  await pg.end().catch(() => {});
  await browser.close();
  console.log(`\n座號加入：通過 ${passed} 項，失敗 ${fails.length} 項（截圖：${SHOTS}）`);
  if (fails.length) { fails.forEach((m) => console.log('  FAIL -', m)); process.exitCode = 1; }
})();
