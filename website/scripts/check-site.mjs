import assert from 'node:assert/strict';
import {readFile, readdir} from 'node:fs/promises';
import {isAbsolute, join, relative, sep} from 'node:path';
import {fileURLToPath} from 'node:url';

const root = fileURLToPath(new URL('../.vitepress/dist/', import.meta.url));
const base = '/cc-bot/';
const site = 'https://zzusp.github.io';
async function allFiles(dir) {
  const children = await readdir(dir, {withFileTypes: true});
  return (await Promise.all(children.map(child => child.isDirectory()
    ? allFiles(join(dir, child.name))
    : join(dir, child.name)))).flat();
}
const files = new Set((await allFiles(root)).map(file => relative(root, file).split(sep).join('/')));
const routes = ['index.html','guide/getting-started.html','guide/deployment.html','guide/models.html','guide/usage.html','guide/channels.html','guide/automation.html','guide/security.html','reference/index.html'];
for (const route of routes) assert(files.has(route), 'Missing page: ' + route);
for (const file of files) {
  assert(!/(^|\/)(?:\.env(?:\.|$)|node_modules|data\/|.*\.sqlite(?:-|$))/i.test(file), 'Unexpected private output: ' + file);
  if (!file.endsWith('.html')) continue;
  const html = await readFile(join(root, file), 'utf8');
  if (file !== '404.html') {
    assert.match(html, /<html lang="zh-CN"/);
    assert.match(html, /<title>.+?<\/title>/);
  }
  for (const match of html.matchAll(/\s(?:href|src)="([^"]+)"/g)) {
    const value = match[1];
    if (!value.startsWith('/') || value.startsWith('//')) continue;
    const target = new URL(value, site);
    assert.equal(target.origin, site);
    assert(target.pathname.startsWith(base), file + ' points outside the project path: ' + value);
    const path = decodeURIComponent(target.pathname.slice(base.length));
    assert(!isAbsolute(path) && !path.split('/').includes('..'));
    assert(files.has(path.endsWith('/') || !path ? path + 'index.html' : path), file + ' has a missing target: ' + value);
  }
  assert(!/\b(?:10\.\d+\.\d+\.\d+|192\.168\.\d+\.\d+|172\.(?:1[6-9]|2\d|3[01])\.\d+\.\d+)\b/.test(html), file + ' includes a private network address');
}
console.log('Verified ' + routes.length + ' public pages, project-base links, and output boundary.');
