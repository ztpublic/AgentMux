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
