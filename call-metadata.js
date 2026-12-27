'use strict';

// Columns rendered by the Verint interaction results grid, not transport properties from GetMedia.
const CALL_FIELDS = Object.freeze({
  audio_start_time:'Hora de inicio',
  duration:'Duración de interacción',
  personal_name:'Empleado',
  cd9:'CallTermination/DispositionCode',
  call_id:'ID de contacto',
  contact_actions:'Marcas de contactos',
  ani:'Marcado desde (ANI)',
  dnis:'Marcado a (DNIS)',
  string_extension:'Extensión',
  sri:'Datos',
  media_type:'Tipo de medios',
  interaction_type:'Tipo de interacción',
  session_total_hold_time:'Tiempo total en espera de la interacción',
  audio_channel:'Canal',
  recorder:'Grabadora',
});
const DEFAULT_FILENAME_FIELDS = Object.freeze(['audio_start_time', 'duration', 'personal_name']);
const FILENAME_FIELDS_KEY = 'filenameFields';

function normalizeCallMetadata(candidate) {
  const fields = {};
  for (const [key,label] of Object.entries(CALL_FIELDS)) {
    const value = typeof candidate?.[key] === 'string' ? candidate[key].replace(/\s+/g,' ').trim() : '';
    if (value && value !== label) fields[key] = value.slice(0,300).toWellFormed().trimEnd();
  }
  return Object.keys(fields).length ? fields : null;
}

function normalizeFilenameFields(keys) {
  return Array.isArray(keys) ? [...new Set(keys.filter(key => typeof key === 'string' && Object.hasOwn(CALL_FIELDS,key)))] : DEFAULT_FILENAME_FIELDS;
}

async function selectedFilenameFields() {
  return normalizeFilenameFields((await chrome.storage.local.get(FILENAME_FIELDS_KEY))[FILENAME_FIELDS_KEY]);
}

function callStartKey(value) {
  const match = /^(\d{2})\/(\d{2})\/(\d{4}) (\d{2}):(\d{2}):(\d{2})$/.exec(value);
  return match ? match[3] + match[2] + match[1] + '-' + match[4] + match[5] + match[6] : '';
}

function sanitizeName(value) {
  return String(value || '').replace(/\.mp4$/i,'').normalize('NFKC').replace(/[<>:"/\\|?*\x00-\x1F]/g,'_')
    .replace(/\s+/g,'_').replace(/^_+|_+$/g,'').slice(0,50).toWellFormed();
}

function suggestCallFilename(fields, keys) {
  if (!fields || !keys.length) return '';
  const parts = [];
  for (const key of keys) {
    const value = fields[key];
    if (!value) return '';
    parts.push(key === 'audio_start_time' ? callStartKey(value) || value : value);
  }
  return sanitizeName(parts.join('_'));
}
