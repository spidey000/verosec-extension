import {pbkdf2Sync, randomBytes} from 'node:crypto';
import {writeFileSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {resolve, dirname} from 'node:path';
import {emitKeypressEvents} from 'node:readline';

function hidden(prompt) {
  const input = process.stdin;
  if (!input.isTTY) throw new Error('Se requiere una terminal o VEROSEC_PANEL_PASSWORD.');
  emitKeypressEvents(input);
  process.stderr.write(prompt);
  return new Promise((resolve, reject) => {
    const chars = [];
    function onKeypress(text, key) {
      if ((key.ctrl && key.name === 'c') || key.name === 'return' || key.name === 'enter') {
        input.off('keypress', onKeypress);
        input.setRawMode(false);
        input.pause();
        process.stderr.write('\n');
        if (key.ctrl && key.name === 'c') reject(new Error('Cancelado.'));
        else resolve(chars.join(''));
      } else if (key.name === 'backspace') chars.pop();
      else if (text && !key.ctrl && !key.meta && !/[\x00-\x1f\x7f]/u.test(text)) chars.push(...text);
    }
    input.on('keypress', onKeypress);
    input.setRawMode(true);
    input.resume();
  });
}

try {
  const password = process.env.VEROSEC_PANEL_PASSWORD ?? await hidden('Contraseña: ');
  if (process.env.VEROSEC_PANEL_PASSWORD === undefined && password !== await hidden('Repetir contraseña: ')) throw new Error('Las contraseñas no coinciden.');
  if (password.length !== 4 || !/^[0-9]{4}$/.test(password)) throw new Error('Introduce un PIN de cuatro dígitos.');
  const salt = randomBytes(16), hash = pbkdf2Sync(password, salt, 600000, 32, 'sha256');
  const target = resolve(dirname(fileURLToPath(import.meta.url)), '../panel-access.js');
  writeFileSync(target, `globalThis.VEROSEC_PANEL_ACCESS = Object.freeze({salt:Uint8Array.from([${[...salt]}]),hash:Uint8Array.from([${[...hash]}])});\n`);
  console.log('Configuración de acceso actualizada.');
} catch (error) { console.error(error.message); process.exitCode = 1; }
