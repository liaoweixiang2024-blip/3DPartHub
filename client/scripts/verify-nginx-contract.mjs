// nginx.conf 静态合同：location 匹配优先级是本仓库事故多发区——
// 正则 location 会压过普通前缀 location，历史上咬过两次：
//   1. favicon/logo/watermark 正则里 try_files $uri 拼出 /app/static/static/ 双重路径
//   2. 根级缓存正则劫持 X-Accel-Redirect 内部 URI /_protected_static/...，
//      加速下载（分享 glb 预览、工单/询价图片附件）全变裸 404（v5.4.6 回归）
// 本脚本锁住已知坑位不变量，改动 nginx.conf 时 CI 先红再说。
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const conf = readFileSync(join(dirname(fileURLToPath(import.meta.url)), '..', 'nginx.conf'), 'utf8');
const failures = [];
const check = (ok, msg) => {
  if (!ok) failures.push(msg);
};

// 按「location [修饰符] <path> {」行定位块，取到 4 空格缩进的闭括号为止
function locationBlock(path) {
  const esc = path.replaceAll('/', '\\/');
  const head = conf.match(new RegExp(`^ *location( [^\\s{/][^\\s]*)? ${esc} \\{`, 'm'));
  if (!head || head.index == null) return null;
  const end = conf.indexOf('\n    }', head.index);
  return end < 0 ? null : conf.slice(head.index, end);
}

// ── X-Accel 内部 location：^~ + internal 一个都不能少 ──────────────────
// ^~ 让最长前缀命中后跳过正则检查，防止任何后加的正则 location 劫持内部
// 重定向；internal 保证外部直访 404。去掉任一个都会把加速下载打穿。
for (const dir of ['/_protected_static/', '/_protected_uploads/']) {
  const block = locationBlock(dir);
  check(block != null, `缺少 location ${dir} 块`);
  if (block) {
    check(block.split('\n')[0].includes('^~'), `location ${dir} 必须带 ^~（正则 location 会劫持 X-Accel 内部重定向）`);
    check(block.includes('internal;'), `location ${dir} 必须保留 internal（禁止外部直访）`);
  }
}

// ── 根级固定名缓存正则：排除清单必须含 _protected_ ──────────────────
const rootRegex = conf.match(/location ~\* \^\/\(\?!([^)]+)\)/);
check(rootRegex != null, '缺少根级缓存正则 location（发版后固定名文件被钉旧版的修复）');
if (rootRegex) {
  const excludes = rootRegex[1].split('|').map((alt) => alt.trim());
  check(
    excludes.includes('_protected_'),
    `根级缓存正则的负向前瞻必须排除 _protected_（否则劫持 X-Accel 内部 URI，当前排除清单：${rootRegex[1]}）`,
  );
  // 排除清单同时必须保住 assets/static/api/uploads（各自有既定缓存策略）
  for (const keep of ['assets/', 'static/', 'api/', 'uploads/']) {
    check(excludes.includes(keep), `根级缓存正则的排除清单丢了 ${keep}`);
  }
}

// ── 外层代理零配置：文件服务响应必须带 X-Accel-Buffering: no ──────────
// 独立反代（宝塔等）默认 proxy_buffering 会把大文件/流式下载缓冲到本地盘
// （曾掐流）；nginx 标准语义是收到上游的 X-Accel-Buffering: no 自动对该
// 响应关缓冲。这五个 location 覆盖全部文件服务路径，丢了头就要外层手配。
for (const dir of ['/api/', '/static/', '/static/models/', '/_protected_static/', '/_protected_uploads/']) {
  const block = locationBlock(dir);
  check(
    block != null && block.includes('X-Accel-Buffering "no"'),
    `location ${dir} 必须下发 X-Accel-Buffering "no"（外层代理自动关缓冲，免特殊配置）`,
  );
}

// ── 既有缓存策略不回退 ──────────────────────────────────────────────
check(/location = \/version\.json \{[\s\S]*?no-store/.test(conf), 'version.json 必须 no-store（静默自动更新依赖它实时）');
check(/location = \/sw\.js \{[\s\S]*?no-store/.test(conf), 'sw.js 必须 no-store');
check(/location = \/index\.html \{[\s\S]*?no-cache, no-store/.test(conf), 'index.html 必须 no-cache');
check(/location \/assets\/ \{[\s\S]*?immutable/.test(conf), '/assets/ 哈希产物必须 immutable');
check(
  /location ~\* \^\/static\/\(favicon\|logo\|watermark\)\/\(\.\+\)\$ \{[\s\S]*?alias \/app\/static\/;[\s\S]*?try_files \/\$1\/\$2/.test(conf),
  'favicon/logo/watermark 正则必须用捕获组映射 alias（防 /app/static/static/ 双重路径）',
);

// ── 品牌 SVG 必须落沙箱 ──────────────────────────────────────────────
// favicon/logo/watermark 下的 SVG 同时匹配「品牌资源」与「通用 SVG 沙箱」两个
// 正则，nginx 取配置顺序里首个命中的——品牌资源正则在前，SVG 沙箱永远轮不到，
// 管理员上传的 SVG 直开即站内脚本执行。专用沙箱块必须排在品牌资源块之前。
const BRAND_SVG = 'location ~* ^/static/(favicon|logo|watermark)/(.+\\.svg)$ {';
const BRAND_ANY = 'location ~* ^/static/(favicon|logo|watermark)/(.+)$ {';
const brandSvgAt = conf.indexOf(BRAND_SVG);
const brandAnyAt = conf.indexOf(BRAND_ANY);
check(brandSvgAt >= 0, '缺少品牌资源 SVG 沙箱 location（favicon/logo/watermark 下的 SVG 直开可执行脚本）');
check(
  brandSvgAt >= 0 && brandAnyAt >= 0 && brandSvgAt < brandAnyAt,
  '品牌资源 SVG 沙箱 location 必须声明在品牌资源 location 之前（nginx 取首个匹配的正则）',
);
if (brandSvgAt >= 0) {
  const block = conf.slice(brandSvgAt, conf.indexOf('\n    }', brandSvgAt));
  check(/Content-Security-Policy "[^"]*\bsandbox\b"/.test(block), '品牌资源 SVG location 必须带 sandbox CSP');
  check(
    /Cache-Control "public, max-age=300, must-revalidate"/.test(block),
    '品牌资源 SVG location 的缓存策略必须与品牌资源 location 一致（must-revalidate，不能 immutable）',
  );
}

if (failures.length > 0) {
  console.error(`nginx.conf 合同检查失败（${failures.length} 项）：`);
  for (const f of failures) console.error(`  ✗ ${f}`);
  process.exit(1);
}
console.log('nginx.conf 合同检查通过');
