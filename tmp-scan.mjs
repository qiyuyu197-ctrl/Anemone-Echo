import fs from 'node:fs';
import path from 'node:path';
const root = 'public/assets/memento/characters';
const dirs = fs.readdirSync(root).filter((d) => fs.statSync(path.join(root, d)).isDirectory());
const counts = new Map();
const perChar = [];
for (const d of dirs) {
  const p = path.join(root, d, 'model3.json');
  if (!fs.existsSync(p)) continue;
  const j = JSON.parse(fs.readFileSync(p, 'utf8'));
  const groups = Object.keys(j.FileReferences?.Motions || {});
  perChar.push({ d, groups });
  for (const g of groups) counts.set(g, (counts.get(g) || 0) + 1);
}
console.log('characters:', perChar.length);
console.log([...counts.entries()].sort((a,b)=>b[1]-a[1]).map(([k,v])=>`${k}=${v}`).join(' '));
const homeish = perChar.filter(c => c.groups.some(g => /Home|Loop[2-4]|EFIdle|IdleAction/.test(g)));
console.log('with home/loop groups:', homeish.length);
console.log(JSON.stringify(homeish.slice(0,5), null, 1));
