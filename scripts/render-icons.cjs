// 仅在设计变更时运行。常规打包直接使用仓库内的 ICNS 和 ICO。
const { Resvg } = require('@resvg/resvg-js');
const { readFileSync, writeFileSync, mkdtempSync, rmSync } = require('node:fs');
const { execFileSync } = require('node:child_process');
const { tmpdir } = require('node:os');
const { join } = require('node:path');

const svg = readFileSync('desktop-icons/app.svg', 'utf8');
const temp = mkdtempSync(join(tmpdir(), 'publisher-icons-'));

function render(size, platform) {
  // Dock 使用标准留白，Windows 任务栏尽量占满。小尺寸去掉阴影和折面，保留清晰的轮廓。
  const small = size <= 32;
  const padding = platform === 'mac' ? (small ? 72 : 124) : (small ? 0 : 40);
  const box = [-padding, -padding, 1024 + padding * 2, 1024 + padding * 2].join(' ');
  let art = svg.replace(/viewBox="[^"]+"/, 'viewBox="' + box + '"');
  if (small) art = art.replace(/id="(base-shadow|edge|depth|details)"/g, '$& display="none"');
  const png = new Resvg(art, { fitTo: { mode: 'width', value: size * (size < 256 ? 4 : 2) } }).render().asPng();
  const file = join(temp, platform + size + '.png');
  execFileSync('magick', ['png:-', '-resize', size + 'x' + size, '-strip', '-depth', '8', 'PNG32:' + file],
    { input: png });
  return file;
}

function chunk(type, data) {
  const header = Buffer.alloc(8);
  header.write(type, 'ascii');
  header.writeUInt32BE(data.length + 8, 4);
  return Buffer.concat([header, data]);
}

try {
  const sizes = [16, 20, 24, 32, 40, 48, 64, 96, 128, 256];
  execFileSync('magick', [...sizes.map(n => render(n, 'win')), 'win_app/windows/runner/resources/app_icon.ico']);

  // ICNS 中同一像素尺寸可对应两种逻辑大小。每个条目都嵌入完整 PNG。
  const mac = { icp4: 16, icp5: 32, ic07: 128, ic08: 256, ic09: 512,
    ic11: 32, ic12: 64, ic13: 256, ic14: 512, ic10: 1024 };
  const images = new Map();
  const parts = Object.entries(mac).map(([type, size]) => {
    if (!images.has(size)) images.set(size, readFileSync(render(size, 'mac')));
    return chunk(type, images.get(size));
  });
  writeFileSync('mac-app/AppIcon.icns', chunk('icns', Buffer.concat(parts)));
} finally {
  rmSync(temp, { recursive: true, force: true });
}
