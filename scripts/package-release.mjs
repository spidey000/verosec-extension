import {pbkdf2Sync, timingSafeEqual} from 'node:crypto';
import {execFileSync} from 'node:child_process';
import {mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync} from 'node:fs';
import {join, resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {runInNewContext} from 'node:vm';

const root = fileURLToPath(new URL('../', import.meta.url));
const read = file => readFileSync(join(root, file), 'utf8');

try {
  const context = {};
  runInNewContext(read('panel-access.js'), context, {filename:'panel-access.js', timeout:1000});
  const {salt, hash} = context.VEROSEC_PANEL_ACCESS ?? {};
  if (salt?.length !== 16 || hash?.length !== 32 ||
      !timingSafeEqual(pbkdf2Sync('4234', Buffer.from(salt), 600000, 32, 'sha256'), Buffer.from(hash))) {
    throw new Error('El verificador no corresponde al PIN de distribución. No se creó el ZIP.');
  }
  const manifest = JSON.parse(read('manifest.json'));
  const files = new Set([
    'manifest.json', manifest.background.service_worker, manifest.side_panel.default_path,
    ...manifest.content_scripts.flatMap(({js, css}) => [...(js ?? []), ...(css ?? [])]),
    ...Object.values(manifest.icons), ...Object.values(manifest.action.default_icon),
    'environments.js', 'call-metadata.js', 'offscreen.html', 'offscreen.js',
    'panel-access.js', 'panel-lock.js', 'sidepanel.css', 'sidepanel.js', 'shift-goal.js',
    'quick-upload.html', 'quick-upload.js',
  ]);
  const output = resolve(process.argv[2] ?? '.');
  mkdirSync(output, {recursive:true});
  const temp = mkdtempSync(join(output, '.verosec-release-'));
  const name = `verosec-extension-v${manifest.version}.zip`;
  try {
    execFileSync('zip', ['-q', '-X', join(temp, name), ...files], {cwd:root, stdio:'inherit'});
    renameSync(join(temp, name), join(output, name));
  } finally { rmSync(temp, {recursive:true, force:true}); }
  console.log(join(output, name));
} catch (error) { console.error(error.message); process.exitCode = 1; }
