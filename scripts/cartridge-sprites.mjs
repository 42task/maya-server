// One grid unit per pixel. Each shell gets a different label and silhouette on the label.
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
const sharp = createRequire(new URL('../apps/api/package.json', import.meta.url))('sharp');
const labels = [
  ['91dfb0', ['...XX...', '..XXXX..', '..X.XX..', '..XXXXXX', '.XXXXX..', 'X.XXXX..', '.XXXX...', '........']],
  ['f47950', ['....XX..', '...XX...', '..XX....', '.XXXXXX.', '....XX..', '...XX...', '..XX....', '.X......']],
  ['9ecdfa', ['...XX...', '...XX...', 'XXXXXXXX', '.XXXXXX.', '..XXXX..', '.XXXXXX.', '.XX..XX.', '........']],
  ['ffce52', ['X..XX..X', 'XX.XX.XX', 'XXXXXXXX', 'X.XXXX.X', 'XXXXXXXX', '.XXXXXX.', '........', '.XXXXXX.']],
];
for (const [i, [accent, icon]] of labels.entries()) {
  const data = Buffer.alloc(32 * 32 * 4);
  const ink = '142d32', light = 'fff4d4';
  function box(x,y,w,h,color) {
    const pixel = parseInt(color + 'ff',16);
    for(let j=y;j<y+h;j++) for(let k=x;k<x+w;k++) data.writeUInt32BE(pixel,(j*32+k)*4);
  }
  box(2,3,28,25,ink); box(4,2,24,27,ink); box(5,28,22,2,ink);
  box(4,4,24,22,'466171'); box(4,4,24,1,'80959d'); box(4,5,1,20,'80959d');
  box(7,4,18,16,ink); box(8,4,16,15,accent); box(9,5,14,1,light);
  icon.forEach((line,y)=>[...line].forEach((p,x)=>{if(p==='X') box(12+x,7+y,1,1,ink);}));
  box(9,16,14,2,ink); box(10,16,6,1,light); box(17,16,3,1,light);
  for(const y of [21,23]) box(6,y,20,1,ink);
  for(let x=8;x<=24;x+=2) box(x,27,1,2,'ffce52');
  await sharp(data,{raw:{width:32,height:32,channels:4}}).resize(128,128,{kernel:'nearest'}).png()
    .toFile(fileURLToPath(new URL('../apps/miniprogram/assets/workshop/tape-'+i+'.png',import.meta.url)));
}
