import fs from 'node:fs';
import path from 'node:path';
const root='public/assets/memento/characters';
const groups=['Idle','IdleAction','HomeIdle','Loop2','Loop3','Loop4','TalkIn','TalkLoop','TalkOut','MemoryIn','MemoryLoop','MemoryOut','EFIdle','Skill','MonologueLoop','IdleExpression'];
const out={};
for (const g of groups) out[g]=[];
for (const d of fs.readdirSync(root)) {
  const p=path.join(root,d,'model3.json');
  if (!fs.existsSync(p)) continue;
  const j=JSON.parse(fs.readFileSync(p,'utf8'));
  const m=j.FileReferences?.Motions||{};
  for (const g of groups) {
    if (!m[g]?.[0]?.File) continue;
    const f=path.join(root,d,'motions',m[g][0].File);
    let meta=null;
    if (fs.existsSync(f)) { try { const k=JSON.parse(fs.readFileSync(f,'utf8')); meta={durations:k.Meta?.Duration, loop:k.Meta?.Loop, fadeIn:k.Meta?.FadeInTime, fadeOut:k.Meta?.FadeOutTime}; } catch {} }
    out[g].push({d, file:m[g][0].File, ...meta});
  }
}
for (const g of groups) {
  const arr=out[g];
  if (!arr.length) { console.log(g, 'none'); continue; }
  const dur=arr.map(a=>a.durations).filter(v=>typeof v==='number');
  const fi=arr.map(a=>a.fadeIn).filter(v=>typeof v==='number');
  console.log(g, 'n='+arr.length, 'dur', (dur.length?Math.min(...dur).toFixed(2)+'..'+Math.max(...dur).toFixed(2):'?'), 'fadeIn', JSON.stringify([...new Set(fi)]).slice(0,80), 'loopSet', JSON.stringify([...new Set(arr.map(a=>a.loop))]));
  console.log('   sample', JSON.stringify(arr[0]));
}
