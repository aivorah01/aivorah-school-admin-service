const path = require('path');
const { TextDecoder } = require('util');

const zip = new Set(['zip', 'docx', 'xlsx', 'pptx', 'odt', 'ods', 'odp', 'epub']);
const text = new Set(['txt', 'csv', 'tsv', 'md', 'json']);
const office = new Set(['doc', 'xls', 'ppt']);

// Keep active web content out of the viewer. Documents and archives are served
// as authenticated downloads; the server never opens or extracts their contents.
function readAttachment(file) {
  const ext = path.extname(file.originalname).slice(1).toLowerCase();
  const buffer = file.buffer;
  const ascii = (offset, value) => buffer.subarray(offset, offset + value.length).equals(Buffer.from(value));
  const bytes = (hex) => buffer.subarray(0, hex.length / 2).equals(Buffer.from(hex, 'hex'));
  const type = (
    (ext === 'png' && bytes('89504e470d0a1a0a')) ||
    (['jpg', 'jpeg'].includes(ext) && bytes('ffd8ff')) ||
    (ext === 'gif' && (ascii(0, 'GIF87a') || ascii(0, 'GIF89a'))) ||
    (ext === 'webp' && ascii(0, 'RIFF') && ascii(8, 'WEBP'))
  ) ? 'image' : (
    (['mp4', 'm4v', 'mov'].includes(ext) && ascii(4, 'ftyp')) ||
    (['webm', 'mkv'].includes(ext) && bytes('1a45dfa3'))
  ) ? 'video' : (
    (ext === 'mp3' && (ascii(0, 'ID3') || (buffer[0] === 255 && (buffer[1] & 224) === 224))) ||
    (ext === 'wav' && ascii(0, 'RIFF') && ascii(8, 'WAVE')) ||
    (['ogg', 'oga', 'opus'].includes(ext) && ascii(0, 'OggS')) ||
    (ext === 'flac' && ascii(0, 'fLaC')) ||
    (ext === 'm4a' && ascii(4, 'ftyp'))
  ) ? 'audio' : null;
  if (type) return { ext, type, resourceType: type === 'audio' ? 'video' : type };
  if (text.has(ext)) {
    try {
      new TextDecoder('utf-8', { fatal: true }).decode(buffer);
      if (buffer.length && !buffer.includes(0)) return { ext, type: 'file', resourceType: 'raw' };
    } catch { /* Invalid UTF-8 is not a supported text attachment. */ }
  }
  if ((zip.has(ext) && (bytes('504b0304') || (ext === 'zip' && bytes('504b0506'))))
    || (office.has(ext) && bytes('d0cf11e0a1b11ae1'))
    || (ext === 'pdf' && ascii(0, '%PDF-'))
    || (ext === '7z' && bytes('377abcaf271c'))
    || (ext === 'rar' && bytes('526172211a07'))
    || (['gz', 'tgz'].includes(ext) && bytes('1f8b'))) {
    return { ext, type: 'file', resourceType: 'raw' };
  }
  return null;
}

module.exports = { readAttachment };
