import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const out = path.join(root, 'app', 'web');
fs.mkdirSync(out, { recursive: true });
const {outputFiles} = await build({
  write: false,
  absWorkingDir: root,
  entryPoints: ['src/web/ui/app.tsx'],
  outfile: 'app/web/app.js',
  bundle: true,
  format: 'iife',
  platform: 'browser',
  target: ['es2020'],
  minify: false,
  sourcemap: false,
  tsconfigRaw: { compilerOptions: { target: 'ES2022', useDefineForClassFields: true, jsx: 'react-jsx' } },
  logLevel: 'info',
});
for (const name of ['index.html', 'manifest.webmanifest', 'ramo-icon-192.png', 'sw.js', 'offline.html']) {
  fs.copyFileSync(path.join(root, 'src/web/ui', name), path.join(out, name));
}
fs.copyFileSync(path.join(root,'src/native/icon.png'),path.join(out,'ramo-icon.png'));
for (const file of outputFiles) {
  const name = path.basename(file.path);
  fs.writeFileSync(path.join(out, name === 'app.css' ? 'style.css' : name), file.contents);
}
console.log('Ramo Web built without changing the desktop renderer.');
