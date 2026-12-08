// 測試共用：學生從正常入口加入（輸入座號 → 選擇組別 → 加入 → 確認加入）
let n = 0;
exports.nextSeat = () => ++n;
// p：Playwright 頁面；group：組別號碼；opts.tap：觸控；opts.seat：指定座號（預設依序 1、2、3…）
exports.joinGroup = async (p, group, { tap = false, seat } = {}) => {
  const s = seat ?? exports.nextSeat();
  await p.waitForSelector('.s-seat');
  await p.locator('.s-seat').fill(String(s));
  const g = p.locator(`.s-group:has(.n:text-is("${group}"))`);
  if (tap) await g.tap(); else await g.click();
  const go = p.locator('.s-join-go');
  if (tap) await go.tap(); else await go.click();
  const ok = p.locator('dialog button:has-text("確認加入")');
  if (tap) await ok.tap(); else await ok.click();
  return s;
};
