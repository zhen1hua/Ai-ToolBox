const path = require('path');
const { threeWayMerge, parseConflictMarkers, resolveConflicts } = require(path.join(__dirname, '../../build/main/spec-sync/merge-engine'));
let pass = 0, fail = 0;
function check(name, cond, detail) {
  if (cond) { pass++; console.log('  PASS ' + name); }
  else { fail++; console.log('  FAIL ' + name + (detail ? ' -- ' + detail : '')); }
}
function line() { console.log('-'.repeat(64)); }
const v1 = [
  '# 项目规范', '',
  '## 1. 分支管理', '主分支为 main，功能分支从 main 切出。', '',
  '## 2. 提交规范', '提交信息格式：type(scope): subject', '',
  '## 3. 代码审查', '所有 PR 至少 1 人 review。', '',
].join('\n');

console.log('场景1：原稿新增章节，项目未改 -> 项目获得更新');
{
  const v2 = v1 + '\n## 4. 依赖管理\n新增依赖需在 PR 中说明用途。\n';
  const r = threeWayMerge(v1, v2, v1);
  check('无冲突', !r.hasConflict);
  check('获得新章节', r.merged.includes('## 4. 依赖管理'));
}
line();
console.log('场景2：A改某段，B改另一段 -> 各自保留互不影响');
{
  const a = v1.replace('所有 PR 至少 1 人 review。', '所有 PR 至少 1 人 review。\nA团队：支付类需2人。');
  const b = v1.replace('提交信息格式：type(scope): subject', '提交信息格式：type(scope): subject\nB团队：scope 取值 web/api。');
  const ra = threeWayMerge(v1, v1, a);
  const rb = threeWayMerge(v1, v1, b);
  check('A保留自己修改', !ra.hasConflict && ra.merged.includes('支付类需2人'));
  check('B保留自己修改', !rb.hasConflict && rb.merged.includes('scope 取值 web/api'));
  check('A不含B修改', !ra.merged.includes('scope 取值'));
  check('B不含A修改', !rb.merged.includes('支付类需2人'));
}
line();
console.log('场景3：原稿更新 + 项目修改并存 -> 两者都保留');
{
  const target = v1.replace('所有 PR 至少 1 人 review。', '所有 PR 至少 1 人 review。\nA团队：支付类需2人。');
  const origin = v1.replace('主分支为 main，功能分支从 main 切出。', '主分支为 main，功能分支从 main 切出。发布分支 release/*。')
    + '\n## 4. 依赖管理\n新增依赖需说明。\n';
  const r = threeWayMerge(v1, origin, target);
  check('无冲突', !r.hasConflict, r.conflicts.length ? JSON.stringify(r.conflicts) : '');
  check('保留项目修改', r.merged.includes('支付类需2人'));
  check('保留原稿更新', r.merged.includes('发布分支 release/*') && r.merged.includes('## 4. 依赖管理'));
}
line();
console.log('场景4：同一处改不同内容 -> 标记冲突，人工裁决');
{
  const target = v1.replace('所有 PR 至少 1 人 review。', '所有 PR 至少 3 人 review。（项目自定）');
  const origin = v1.replace('所有 PR 至少 1 人 review。', '所有 PR 至少 2 人 review。');
  const r = threeWayMerge(v1, origin, target);
  check('检测到冲突', r.hasConflict);
  check('写入冲突标记', r.merged.includes('<<<<<<<') && r.merged.includes('=======') && r.merged.includes('>>>>>>>'));
  check('冲突块解析', parseConflictMarkers(r.merged).length === 1);
  const res = resolveConflicts(r.merged, [{ index: 0, choice: 'origin' }]);
  check('裁决后无残留标记', res.remaining === 0 && !res.resolved.includes('<<<<<<<'));
  check('裁决为原稿内容', res.resolved.includes('至少 2 人 review'));
  const res2 = resolveConflicts(r.merged, [{ index: 0, choice: 'both' }]);
  check('都保留含双方文本', res2.resolved.includes('至少 2 人 review') && res2.resolved.includes('至少 3 人 review'));
}
line();
console.log('场景5：两边改成一样 -> 不算冲突');
{
  const same = '所有 PR 至少 2 人 review。';
  const origin = v1.replace('所有 PR 至少 1 人 review。', same);
  const target = v1.replace('所有 PR 至少 1 人 review。', same);
  const r = threeWayMerge(v1, origin, target);
  check('无冲突', !r.hasConflict);
}
line();
console.log('场景6：只项目改 -> 保留项目修改');
{
  const target = v1.replace('所有 PR 至少 1 人 review。', '所有 PR 至少 1 人 review。\n项目自定义条款。');
  const r = threeWayMerge(v1, v1, target);
  check('无冲突', !r.hasConflict);
  check('保留项目修改', r.merged.includes('项目自定义条款'));
  check('内容等于项目文件', r.merged === target);
}
line();
console.log('场景7：base 为空（首次同步）-> origin 整体下发');
{
  const r = threeWayMerge('', v1, '');
  check('无冲突', !r.hasConflict);
  check('拿到原稿全文', r.merged.includes('# 项目规范') && r.merged.includes('## 3. 代码审查'));
}
line();
console.log('场景8：多处冲突 + 部分裁决 -> remaining 计数');
{
  const target = v1
    .replace('主分支为 main，功能分支从 main 切出。', '项目A：分支策略不同。')
    .replace('所有 PR 至少 1 人 review。', '项目A：review 3人。');
  const origin = v1
    .replace('主分支为 main，功能分支从 main 切出。', '原稿：分支策略更新。')
    .replace('所有 PR 至少 1 人 review。', '原稿：review 2人。');
  const r = threeWayMerge(v1, origin, target);
  check('检测到2处冲突', r.conflicts.length === 2, '实际 ' + r.conflicts.length);
  const partial = resolveConflicts(r.merged, [{ index: 0, choice: 'origin' }]);
  check('剩1处未裁决', partial.remaining === 1);
}
line();
console.log('\n结果：通过 ' + pass + '，失败 ' + fail);
process.exit(fail === 0 ? 0 : 1);
