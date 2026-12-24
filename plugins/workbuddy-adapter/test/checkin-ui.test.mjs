/* 分片 D（v0.2.4 每日签到）：CK04 UI 静态断言 + CK07 版本 / 包 / 文档断言。
 * 仓库无 DOM 运行时且不新增依赖：CK04 为源码级静态断言，真实渲染（深 / 浅色 × 390 / 900 / 1440、键盘可达）由测试阶段替身页面人工核对。
 */
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';

const pluginRoot = path.resolve(import.meta.dirname, '..');
const read = (name) => fs.readFileSync(path.join(pluginRoot, name), 'utf8');
const json = (name) => JSON.parse(read(name));

function need(source, needle, label) {
  const text = typeof needle === 'string' ? needle : needle.source;
  if (typeof needle === 'string') {
    assert.ok(source.includes(needle), `${label}：缺少文案「${text}」`);
  } else {
    assert.match(source, needle, `${label}：缺少匹配 /${text}/`);
  }
}

function needAll(source, needles, label) {
  for (const needle of needles) need(source, needle, label);
}

/** 0.2.3（基线 606d731）的权限块逐键冻结副本。 */
const PERMISSIONS_0_2_3 = {
  publicHttp: true,
  network: ['copilot.tencent.com', '*.codebuddy.cn', '*.workbuddy.cn', '*.workbuddy.ai', '*.codebuddy.ai'],
  allowPrivateNetwork: false,
  hostApi: ['config.read', 'http.request', 'log.write'],
};
// v0.3.7：修正 lock 文件 root version 与 package.json 长期不同步的历史欠账（0.2.1/0.1.0 → 0.3.7），此后钉死。
const LOCK_SHA256_0_2_3 = 'ad9c760bbb8bd56ad058f1f7eb7557b8e6ced568f2ce7918f27e7ecec845f7e7';

test('CK04-01 账号行签到信息：12 态 chip 文案固定且拼写一致；不出现「今日未签到」', () => {
  const js = read('ui/app.js');
  const labels = [
    '未签到',
    '已排期',
    '签到中',
    '已签到',
    '已签到 · 待入账',
    '失败',
    '结果未确认',
    '无领取资格',
    '活动已结束',
    '活动未开放',
    '企业账号不支持',
    '需重新授权',
  ];
  needAll(js, labels, 'CK04-01 chip 文案');
  for (const label of labels) {
    need(js, `label: '${label}'`, 'CK04-01 状态表以 12 态为键');
  }
  assert.doesNotMatch(js, /今日未签到/, 'CK04-01：chip 统一「未签到」（06 D-10①）');
  need(js, "label: '账号 / 今日签到'", 'CK04-01 表头');
  need(js, "role: 'group'", 'CK04-01 签到块 role=group');
  need(js, "'aria-label': '今日签到'", 'CK04-01 签到块 aria-label');
  need(js, '待入账', 'CK04-01 待入账标注');
  need(js, 'checkinValueNode', 'CK04-01 到账积分 / 预计时间');
  need(js, 'checkinTimeText', 'CK04-01 最近时间');
});

test('CK04-02 「立即签到」按钮态：进行中 / 终态不可用 / 失败可重试 / 企业与登录失效说明原因', () => {
  const js = read('ui/app.js');
  needAll(js, ['立即签到', '签到中…', '重置状态', '再试一次', '全部签到进行中'], 'CK04-02 按钮');
  need(js, 'CHECKIN_TERMINAL_STATUSES', 'CK04-02 终态集合');
  need(js, "'aria-busy': spec.ariaBusy ? 'true' : undefined", 'CK04-02 进行中 aria-busy');
  need(js, "`立即签到 ${accountDisplayName(account)}`", 'CK04-02 aria-label 带对象名（含备注显示名）');
  need(js, '账号状态已重置，自动签到自下一个窗口恢复', 'CK04-02 重置 toast');
  need(js, '清除冷却与登录失效标记；自动签到自下一个窗口恢复', 'CK04-02 重置 title');
  need(js, '登录已失效，签到已停止', 'CK04-02 登录失效原因常驻明细');
  need(js, '企业账号不参与签到', 'CK04-02 企业账号原因常驻明细');
  need(js, 'checkinFailureDetail', 'CK04-02 失败原因与业务码');
});

test('CK04-03 「全部签到」：工具栏入口、二次确认文案、轮询与刷新恢复（P1）', () => {
  const js = read('ui/app.js');
  needAll(js, ['全部签到', '全部签到中', '将对 ', '个账号依次签到', '不受当前筛选影响', '开始签到'], 'CK04-03 全部签到');
  need(js, "title: '全部签到'", 'CK04-03 确认框标题');
  need(js, '今日已签到的 ', 'CK04-03 已签跳过说明');
  need(js, '/checkin/run', 'CK04-03 受理接口');
  need(js, 'const CHECKIN_POLL_BASE_MS = 3000;', 'CK04-03 轮询间隔 ≥2 秒');
  need(js, 'const CHECKIN_POLL_BACKOFFS_MS = [3000, 6000, 12000];', 'CK04-03 退避 3 → 6 → 12 秒');
  need(js, 'const CHECKIN_POLL_MAX_FAILURES = 5;', 'CK04-03 连续 5 次失败停止');
  need(js, 'checkinPollInFlight', 'CK04-03 请求不重叠');
  need(js, 'runInProgress', 'CK04-03 进行中状态来自接口');
  need(js, 'refreshCheckinDom', 'CK04-03 局部更新');
  need(js, '进度获取失败', 'CK04-03 轮询失败横幅');
  need(js, '全部签到进行中', 'CK04-03 运行中横幅');
  need(js, '全部签到完成', 'CK04-03 完成汇总');
  need(js, '已有全部签到在进行中', 'CK04-03 409 转运行态');
  need(js, "'aria-label': '关闭提示'", 'CK04-03 汇总横幅可关闭');
  need(js, 'stopCheckinPolling();', 'CK04-03 离开标签 / 不可见即停止');
  // 确认框正文只拼数字，不拼账号名
  const body = js.slice(js.indexOf('function openCheckinAll()'), js.indexOf('function stopCheckinPolling()'));
  assert.doesNotMatch(body, /account\.label|\bnickname\b|\buid\b/, 'CK04-03 确认框不拼账号名 / uid');
  assert.match(body, /将对 \$\{pool\} 个账号依次签到/, 'CK04-03 只拼数字 N');
});

test('CK04-04 自动签到开关：调度配置摘要处、可切换、即时生效、说明联动', () => {
  const js = read('ui/app.js');
  need(js, "id: 'auto-checkin-switch'", 'CK04-04 开关 id');
  need(js, "role: 'switch'", 'CK04-04 role=switch');
  need(js, "'aria-checked': String(enabled)", 'CK04-04 aria-checked');
  need(js, 'switch-track', 'CK04-04 轨道');
  need(js, 'switch-thumb', 'CK04-04 滑块');
  needAll(js, ['自动签到已开启：', '自动签到已关闭：', '即时生效', '已关闭，不再发起自动签到', '关闭后立即停止，无需重启'], 'CK04-04 文案');
  need(js, "api('PUT', '/checkin/settings'", 'CK04-04 开关写入接口');
  need(js, 'autoCheckinEnabled: next', 'CK04-04 请求体形状');
  need(js, "role: 'alert'", 'CK04-04 切换失败提示');
  need(js, '自动签到已关闭', 'CK04-04 账号池说明联动');
  need(js, '去开启', 'CK04-04 去开启');
  need(js, "state.tab = 'pool';", 'CK04-04 去开启跳转');
  need(js, "kvItem('凭据密钥'", 'CK04-04 位于调度配置卡');
  // 不存在自动重新开启：唯一写入点是用户点击
  const toggles = [...js.matchAll(/toggleAutoCheckin\(/g)].length;
  assert.equal(toggles, 2, 'CK04-04 toggleAutoCheckin 只有定义与开关点击两处调用');
});

test('CK04-05 四态：加载骨架 / 空态 / 错误态 / 成功态', () => {
  const js = read('ui/app.js');
  need(js, '签到信息加载中', 'CK04-05 加载占位');
  need(js, 'checkin-skeleton', 'CK04-05 骨架样式');
  need(js, '暂无可签到账号', 'CK04-05 空态');
  need(js, '今日可签账号均已签到', 'CK04-05 全部已签');
  need(js, '状态读取异常，自动签到已暂停', 'CK04-05 开关读取异常');
  need(js, '该账号正在签到，请稍候', 'CK04-05 409');
  need(js, '请求超时，正在确认结果', 'CK04-05 超时');
  need(js, '签到失败：', 'CK04-05 失败 toast');
  need(js, '签到结果未确认，今日不再自动重试', 'CK04-05 未确认');
  need(js, '还没有 WorkBuddy 账号', 'CK04-05 空池沿用现有空态');
  need(js, 'class: `toast ${tone}`', 'CK04-05 toast tone（warn 为新增 tone）');
});

test('CK04-06 视觉与可达性：token、断点、命中区 ≥40、北京时间、无 fixed 壳层', () => {
  const js = read('ui/app.js');
  const css = read('ui/styles.css');
  for (const selector of ['.switch', '.switch-track', '.switch-thumb', '.spinner', '.toast.warn', '.kv.span2', '.checkin-btn', '.checkin-all', '.checkin-summary', '.toolbar-note', '.run-banner', '.account-head', '.checkin-line', '.checkin-value']) {
    need(css, selector, 'CK04-06 新增样式');
  }
  need(css, '--account-col-width', 'CK04-06 首列宽度变量');
  need(css, '@media (max-width: 720px)', 'CK04-06 720 断点');
  need(css, '@media (max-width: 899px)', 'CK04-06 899 断点');
  need(css, '--account-col-width: calc(100vw - 98px);', 'CK04-06 <720 首列占满可见宽度');
  need(css, '.switch {\n  position: relative;', 'CK04-06 开关不用 fixed');
  need(css, 'width: 40px;\n  height: 40px;', 'CK04-06 开关 40×40 命中区');
  need(js, "timeZone: 'Asia/Shanghai'", 'CK04-06 时间按北京时间');
  need(js, "hourCycle: 'h23'", 'CK04-06 24 小时制');
  need(js, '11140', 'CK04-06 账号受限业务码');
  need(js, '账号受限', 'CK04-06 账号受限提示');
  need(css, '@media (prefers-reduced-motion: reduce)', 'CK04-06 降动效');
  const fixedRules = [...css.matchAll(/([^{}]+)\{[^}]*position:\s*fixed;/g)].map((m) => m[1].trim());
  for (const selector of fixedRules) {
    assert.match(selector, /\.(modal-backdrop|toast-root|textarea)/, `CK04-06 不允许对页面壳层使用 fixed：${selector}`);
  }
  for (const forbidden of [/\.innerHTML\s*=/, /outerHTML/, /insertAdjacentHTML/, /document\.write/, /eval\(/, /new Function/, /localStorage/, /sessionStorage/, /document\.cookie/, /\bhref:/, /\bsrc:/, /srcset/]) {
    assert.doesNotMatch(js, forbidden, `CK04-06 禁用模式：${forbidden}`);
  }
  need(js, 'aria-hidden', 'CK04-06 装饰元素对辅助技术隐藏');
  need(js, "'aria-live': 'polite'", 'CK04-06 横幅实时区');
});

test('CK04-07 过时文案清除：UI 与 README 不再出现「自动签到：不做 / 不纳入 / 维持不做」类文案', () => {
  const stale = /自动签到[^\n]{0,12}(不做|不纳入|维持不做)|(不做|不纳入)[^\n]{0,6}自动签到/;
  for (const name of ['ui/app.js', 'ui/index.html', 'ui/styles.css', 'README.md']) {
    assert.doesNotMatch(read(name), stale, `CK04-07 ${name} 仍含过时文案`);
  }
  assert.doesNotMatch(read('ui/app.js'), /待接入/, 'CK04-07 既有禁用字样');
});

test('CK07-01 版本与 manifest：四处 0.3.10；dataVersion 1；权限逐键等于 0.2.3；锁文件不变；无依赖', () => {
  const manifest = json('plugin.json');
  const pkg = json('package.json');
  const constantsSrc = read('src/constants.js');
  const readme = read('README.md');
  assert.equal(manifest.version, '0.3.10', 'CK07-01 plugin.json 版本');
  assert.equal(pkg.version, '0.3.10', 'CK07-01 package.json 版本');
  assert.match(constantsSrc, /PLUGIN_VERSION = '0\.3\.10';/, 'CK07-01 constants 版本');
  need(readme, '当前 `0.3.10`', 'CK07-01 README 头部版本');
  need(readme, '`version: 0.3.10`', 'CK07-01 README 版本与回滚');
  assert.equal(manifest.dataVersion, 1, 'CK07-01 dataVersion 保持 1');
  assert.deepEqual(manifest.compatibility, { subdeck: '>=4.25.0' }, 'CK07-01 compatibility 不变');
  assert.deepEqual(manifest.permissions, PERMISSIONS_0_2_3, 'CK07-01 permissions 与 0.2.3 逐键相等');
  assert.equal(Object.keys(manifest.permissions).length, 4, 'CK07-01 权限键无新增');
  assert.equal(manifest.entry, 'src/index.js', 'CK07-01 入口不变');
  assert.equal(JSON.stringify(manifest.configSchema).includes('autoCheckinEnabled'), false, 'CK07-01 configSchema 不登记开关（D-2）');
  const lockHash = crypto.createHash('sha256').update(fs.readFileSync(path.join(pluginRoot, 'package-lock.json'))).digest('hex');
  assert.equal(lockHash, LOCK_SHA256_0_2_3, 'CK07-01 package-lock.json 与 0.3.9 逐字节一致（仅 root version 修正）');
  assert.deepEqual(Object.keys(pkg).filter((key) => /dependenc/i.test(key)), [], 'CK07-01 package.json 无任何 dependencies');
  assert.deepEqual(pkg.scripts, { test: 'node --test test/*.test.mjs' }, 'CK07-01 scripts 仅 test');
  assert.equal(pkg.type, 'module', 'CK07-01 ESM');
});

test('CK07-02 README 翻案说明：替换「不做」口径，说明用户为账号持有者、知情决定', () => {
  const readme = read('README.md');
  assert.doesNotMatch(readme, /\| 自动签到\/成长任务 \| 不做 \|/, 'CK07-02 旧表格行已替换');
  assert.doesNotMatch(readme, /自动签到：维持不做/, 'CK07-02 旧风险条目已替换');
  needAll(readme, ['翻案', '账号持有者', '知情', '口径变更（0.2.4）'], 'CK07-02 翻案说明');
});

test('CK07-03 README 每日签到说明：窗口 / 随机 / 串行 / 限次 / 不跨日 / 业务码表 / 手动入口 / 开关 / 登录失效 / 余额同步', () => {
  const readme = read('README.md');
  const section = readme.slice(readme.indexOf('## 每日签到（v0.2.4）'), readme.indexOf('## 依赖平台待接入'));
  assert.ok(section.length > 1000, 'CK07-03 存在独立「每日签到」小节');
  needAll(section, [
    '[08:00, 10:00)',
    '随机时刻',
    '2–5 秒',
    '每日限次',
    '不跨日',
    '先落账再发请求',
    '10001',
    '14001',
    '仅凭 `code=10001` 或 `code=14001` 记为已签到',
    '立即签到',
    '全部签到',
    'autoCheckinEnabled',
    '登录失效口径',
    '余额同步',
    '调度隔离',
    '固定 UTC+8',
  ], 'CK07-03');
});

test('CK07-04 README 风控告知与灰度观察建议', () => {
  const readme = read('README.md');
  needAll(readme, [
    '模拟每日任务类行为',
    '不代表上游对自动化行为的授权',
    '不保证账号免于风控',
    'X-Device-Token',
    '1–2 个账号',
    '1–2 周',
    '关闭自动签到',
    '11140',
  ], 'CK07-04 风控告知');
});

test('CK07-05 README 登记：两条签到接口 + 开关接口与通道边界、开关存储位置、新增数据文件、升级提示', () => {
  const readme = read('README.md');
  needAll(readme, [
    '仅管理通道',
    '/accounts/:id/checkin',
    '/checkin/run',
    '/checkin/settings',
    'checkin-records.json',
    'checkin-settings.json',
    '默认开启',
    '无数据迁移',
    '升级提示（0.2.4）',
    '旧版本忽略 `checkin-records.json` 与 `checkin-settings.json`',
    '**不是**宿主配置项',
    'checkin-settings.json`，由页面',
  ], 'CK07-05 登记');
  // D-2：开关不出现在「配置项」表格行中
  const configTable = readme.slice(readme.indexOf('## 配置项'), readme.indexOf('## 风险与用户须知'));
  assert.equal(/^\| `autoCheckinEnabled` \|/m.test(configTable), false, 'CK07-05 配置表不列 autoCheckinEnabled');
  for (const key of ['credentialKey', 'defaultRealm', 'cnBackend', 'globalBackend', 'sessionAffinity', 'autoSwitchOn429', 'maxAccountsPerRequest', 'defaultCooldownSeconds', 'publicBaseUrlOverride']) {
    need(configTable, `| \`${key}\` |`, 'CK07-05 既有配置项保留');
  }
});

test('CK07-06 文档脱敏：无真实环境 IP / 内部路径 / 凭据 / 账号标识；公开上游域名不算违规', () => {
  const readme = read('README.md');
  for (const pattern of [/\b\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}\b/, /\/data\//, /\/opt\//, /\/root\//, /wbk_[a-f0-9]{20,}/, /eyJ[A-Za-z0-9_-]{10,}/, /-----BEGIN/, /task-secrets/]) {
    assert.doesNotMatch(readme, pattern, `CK07-06 README 含敏感形态：${pattern}`);
  }
  need(readme, 'www.workbuddy.cn', 'CK07-06 公开契约域名保留');
  for (const name of ['ui/app.js', 'ui/styles.css', 'ui/index.html']) {
    assert.doesNotMatch(read(name), /\/data\/|\/opt\/|\/root\/|task-secrets/, `CK07-06 ${name} 不含内部路径`);
  }
});

test('CK04-S1（返工）DEF-1 回归钉：工具栏计数分母为数量（非 pool.length）；「均已签到」禁用态可达；记录文件损坏有提示行', () => {
  const js = read('ui/app.js');
  // DEF-1：checkinProgress().pool 已是数量，模板与比较都不得再取 .length
  need(js, '今日已签 ${done} / ${pool}', 'CK04-S1 分母');
  need(js, 'done >= pool)', 'CK04-S1 均已签到判定');
  assert.doesNotMatch(js, /\$\{pool\.length\}/, 'CK04-S1 不得对数量取 .length（DEF-1）');
  assert.doesNotMatch(js, /done >= pool\.length/, 'CK04-S1 均已签到判定不得对数量取 .length');
  need(js, 'return { pool: pool.length, done };', 'CK04-S1 checkinProgress 返回数量');
  // 可观测性：记录文件损坏时页面不静默
  needAll(js, ['recordsError', '签到记录文件异常，自动与手动签到已暂停；请按插件文档恢复该文件', 'CHECKIN_RECORDS_ERROR_TEXT', '签到记录文件异常，签到已暂停'], 'CK04-S1 记录文件损坏提示');
  const note = js.slice(js.indexOf('function checkinNoteNode()'), js.indexOf('function checkinTopNode()'));
  assert.match(note, /recordsError/, 'CK04-S1 账号池说明行按 meta.checkin.recordsError 追加提示');
  assert.match(note, /role: 'alert'/, 'CK04-S1 提示为 role=alert');
  const switchNode = js.slice(js.indexOf('function autoCheckinSwitchNode()'), js.indexOf('async function toggleAutoCheckin('));
  assert.match(switchNode, /recordsError/, 'CK04-S1 调度页开关卡同样提示');
});

test('CK07-S1（返工）签到字段白名单唯一事实来源：constants.js 不再定义过期字段表，仅 src/checkin.js 导出', () => {
  const constantsSrc = read('src/constants.js');
  assert.doesNotMatch(constantsSrc, /CHECKIN_VIEW_FIELDS|CHECKIN_STATUS\b|CHECKIN_FAIL_KINDS/, 'CK07-S1 constants.js 过期签到常量已下线');
  const checkinSrc = read('src/checkin.js');
  assert.match(checkinSrc, /export const CHECKIN_VIEW_FIELDS = Object\.freeze\(\[/, 'CK07-S1 字段白名单在 src/checkin.js');
  // 白名单字段表与真实视图一致（不含过期字段名）
  const fields = [...checkinSrc.match(/export const CHECKIN_VIEW_FIELDS = Object\.freeze\(\[([\s\S]*?)\]\);/)[1].matchAll(/'([A-Za-z]+)'/g)].map((m) => m[1]);
  for (const stale of ['failKind', 'resultKind', 'lastAtMs', 'prevAtMs', 'nextAutoAtMs', 'scheduledAtMs']) {
    assert.equal(fields.includes(stale), false, `CK07-S1 过期字段 ${stale} 不得出现在白名单`);
  }
  for (const real of ['status', 'detail', 'bizCode', 'httpStatus', 'credits', 'creditDelayed', 'lastAt', 'prevAt', 'nextAutoAt', 'skipReason', 'recordsError']) {
    assert.equal(fields.includes(real), true, `CK07-S1 白名单缺少真实字段 ${real}`);
  }
});
