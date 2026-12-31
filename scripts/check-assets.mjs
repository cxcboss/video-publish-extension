import { readFileSync, copyFileSync } from 'node:fs';
import { strict as assert } from 'node:assert';

const read = file => readFileSync(file, 'utf8');
const version = JSON.parse(read('chrome-extension/manifest.json')).version;
const spec = read('win_app/pubspec.yaml');
assert.match(version, /^\d+\.\d+\.\d+$/);
assert.equal(spec.match(/^version:\s*([\d.]+)\+\d+$/m)?.[1], version, 'Windows 版本与 manifest 不一致');
const files = [...spec.matchAll(/^\s*- assets\/(\S+)\s*$/gm)].map(match => match[1]);
assert.ok(files.includes('chrome-extension/manifest.json') && files.includes('local-server/server.js'));
for (const file of files) {
  const dest = 'win_app/assets/' + file;
  if (process.argv.includes('--sync')) copyFileSync(file, dest);
  assert.ok(readFileSync(file).equals(readFileSync(dest)), '请同步 ' + dest);
}
console.log('v' + version + ' 已核对 ' + files.length + ' 个 Windows 内置文件');
