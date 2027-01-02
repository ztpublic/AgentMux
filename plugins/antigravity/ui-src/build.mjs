import { build, transform } from 'esbuild';
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

const source = name => new URL(name, import.meta.url);
const [template, stylesheet, js] = await Promise.all([
  readFile(source('index.html'), 'utf8'),
  readFile(source('styles.css'), 'utf8'),
  build({
    entryPoints: [fileURLToPath(source('app.ts'))],
    bundle: true, format: 'iife', platform: 'browser', target: 'es2022',
    minify: true, charset: 'utf8', write: false,
  }),
]);
const css = await transform(stylesheet, { loader: 'css', minify: true, charset: 'utf8' });
const html = template
  .replace('/* STYLES */', () => css.code)
  .replace('/* SCRIPT */', () => js.outputFiles[0].text.replace(/<\/script/gi, '<\\/script'));
const bytes = Buffer.byteLength(html);
if (bytes >= 500_000) throw new Error(`Dashboard exceeds size budget (${bytes} bytes)`);
if (/<script\b[^>]*\bsrc\s*=|<link\b|@import\b|url\s*\(\s*['"]?(?:https?:)?\/\//i.test(html)) {
  throw new Error('Expected a self-contained dashboard');
}
await mkdir(source('../ui/'), { recursive: true });
await writeFile(source('../ui/board.html'), html);
console.log(`ui/board.html · ${bytes.toLocaleString('en-US')} bytes`);

// Both installations ship standalone HTML. Reuse the same settings dialog in
// the hand-authored Codex board when building the full checkout.
if (process.argv.includes('--both')) {
  const codex = source('../../codex/ui/board.html');
  const panel = await build({
    entryPoints: [fileURLToPath(source('settings-panel.ts'))],
    format: 'iife', globalName: 'muxSettings', target: 'es2022',
    minify: true, charset: 'utf8', write: false,
  });
  const extract = (s, start, end) => {
    const i = s.indexOf(start), j = s.indexOf(end, i + start.length);
    if (i < 0 || j < 0) throw new Error('Missing settings block ' + start);
    return s.slice(i, j);
  };
  let board = await readFile(codex, 'utf8');
  function insert(start, end, body) {
    board = board.replace(extract(board, start, end), () => start + '\n' + body.trim() + '\n');
  }
  insert('<!-- SETTINGS DIALOG -->', '<!-- END SETTINGS DIALOG -->',
    extract(template, '<dialog id="settings-dialog"', '<dialog id="confirm-kill"'));
  insert('/* SETTINGS STYLES */', '/* END SETTINGS STYLES */',
    extract(stylesheet, '#settings-dialog {', '#settings-path {') +
    stylesheet.match(/#settings-path \{[^}]*\}/)[0] + '\n@media (max-width: 640px) {\n' +
    extract(stylesheet, '  .settings-body { flex-direction', '@media (max-width: 440px)'));
  insert('// SETTINGS SCRIPT', '// END SETTINGS SCRIPT', panel.outputFiles[0].text.replace(/<\/script/gi, '<\\/script'));
  await writeFile(codex, board);
}
