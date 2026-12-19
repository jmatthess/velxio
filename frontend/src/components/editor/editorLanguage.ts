import { LANGUAGE_ID as RETRO_ASM_ID } from './retroAsmLanguage';

/** Monaco language id for a workspace file name (by extension). */
export function getLanguage(filename: string): string {
  const ext = filename.split('.').pop()?.toLowerCase() ?? '';
  if (ext === 's' || ext === 'asm') return RETRO_ASM_ID;
  if (['ino', 'cpp', 'c', 'cc', 'h', 'hpp'].includes(ext)) return 'cpp';
  if (ext === 'py') return 'python';
  if (ext === 'json') return 'json';
  if (ext === 'md') return 'markdown';
  // Web files (a page served by an ESP32 sketch, an extension's scene page):
  // Monaco ships these languages, they only needed naming.
  if (ext === 'html' || ext === 'htm') return 'html';
  if (ext === 'css') return 'css';
  if (ext === 'js' || ext === 'mjs') return 'javascript';
  // Rust projects (esp-hal). Both ship in Monaco's basic-languages; there is
  // no TOML grammar, and the INI one covers [tables], key = value and #
  // comments well enough for Cargo.toml and .cargo/config.toml.
  if (ext === 'rs') return 'rust';
  if (ext === 'toml') return 'ini';
  if (ext === 'hex') return 'plaintext';
  return 'plaintext';
}
