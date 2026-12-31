import { readFileSync, copyFileSync } from 'node:fs';
import { strict as assert } from 'node:assert';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';

const read = file => readFileSync(file, 'utf8');
const version = JSON.parse(read('chrome-extension/manifest.json')).version;
const spec = read('win_app/pubspec.yaml');
const desktop = JSON.parse(read('desktop-release.json'));
assert.equal(version, desktop.pluginVersion, '插件版本与桌面版锁定的版本不一致');
assert.equal(execFileSync('git', ['rev-parse', 'HEAD:chrome-extension'], { encoding: 'utf8' }).trim(),
  desktop.pluginTree, '插件文件与已发布的桌面版不一致');
assert.match(version, /^\d+\.\d+\.\d+$/);
assert.equal(spec.match(/^version:\s*([\d.]+)\+\d+$/m)?.[1], desktop.version, 'Windows 版与桌面版本号不一致');
const files = [...spec.matchAll(/^\s*- assets\/(\S+)\s*$/gm)].map(match => match[1]);
assert.ok(files.includes('chrome-extension/manifest.json') && files.includes('local-server/server.js'));
for (const file of files) {
  const dest = 'win_app/assets/' + file;
  if (process.argv.includes('--sync')) copyFileSync(file, dest);
  assert.ok(readFileSync(file).equals(readFileSync(dest)), '请同步 ' + dest);
}
console.log('v' + version + ' 已核对 ' + files.length + ' 个 Windows 内置文件');

if (process.argv[2] === '--installed') {
  const git = (...args) => execFileSync('git', args);
  const entries = git('ls-tree', '-r', '-z', '--name-only', 'HEAD:chrome-extension').toString().split('\0').filter(Boolean);
  for (const file of entries) {
    const expected = git('show', 'HEAD:chrome-extension/' + file);
    assert.deepEqual(readFileSync(join(process.argv[3], file)), expected, '安装后内容不一致 ' + file);
  }
  console.log('v' + version + ' 已逐字节核对成品中的 ' + entries.length + ' 个插件文件');
}
