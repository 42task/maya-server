// node scripts/workshop-rooms.mjs (uses the API's existing sharp installation).
// 150 × 64 tile art, exported at 4×. The lower wall stays clear for the three
// independently equipped sprites. Their feet land on row 56 of the desktop.
import { createRequire } from 'node:module';
import { mkdir } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

const sharp = createRequire(new URL('../apps/api/package.json', import.meta.url))('sharp');
const folder = new URL('../apps/miniprogram/assets/workshop/', import.meta.url);
await mkdir(folder, { recursive: true });

const ink = '142d32', dark = '132b38', gold = 'ffce52', red = 'f47950', mint = '91dfb0';
const cream = 'fff2c3';
const times = {
  dawn: {
    sky: ['8968ad', 'db82a1', 'ffa16d', 'ffce75'], clouds: 'ffdf95',
    far: '92597c', near: '544060', pane: 'f5a168',
    wall: 'd99a7d', light: 'f4b47b', shade: 'b57471', trim: '83505a',
    wood: 'd68156', grain: 'aa5b49', edge: 'ffb968',
  },
  day: {
    sky: ['3498bd', '5cc9e3', '87dfe6', 'b7f1df'], clouds: 'fffee1',
    far: '569bb1', near: '326786', pane: 'a5e8e3',
    wall: '92c5b0', light: 'c4dfad', shade: '72a99f', trim: '447776',
    wood: 'd7935a', grain: 'ac6748', edge: 'ffd485',
  },
  night: {
    sky: ['212053', '373477', '554a95', '9265a1'], clouds: '7363ad',
    far: '494477', near: '242346', pane: '8878be',
    wall: '43526c', light: '536787', shade: '304254', trim: '233746',
    wood: 'a26353', grain: '734859', edge: 'e19d64',
  },
};

function canvas() {
  const pixels = Buffer.alloc(150 * 64 * 3);
  function box(x, y, width, height, color) {
    if (x < 0 || y < 0 || x + width > 150 || y + height > 64) throw Error('Room tile outside canvas');
    for (let row = y; row < y + height; row++) {
      for (let col = x; col < x + width; col++) pixels.write(color, (row * 150 + col) * 3, 'hex');
    }
  }
  function stamp(x, y, rows, palette) {
    rows.forEach((row, j) => [...row].forEach((key, i) => {
      if (key !== '.') box(x + i, y + j, 1, 1, palette[key]);
    }));
  }

  async function save(name) {
    await sharp(pixels, { raw: { width: 150, height: 64, channels: 3 } })
      .resize(600, 256, { kernel: 'nearest' }).png({ palette: true })
      .toFile(fileURLToPath(new URL('room-' + name + '.png', folder)));
  }
  return { box, stamp, save };
}

for (const [time, p] of Object.entries(times)) {
  const { box, stamp, save } = canvas();
  // Painted plaster, a pool of window light, then the wooden skirting board.
  box(0, 0, 150, 64, p.wall);
  box(0, 0, 150, 2, p.shade);
  for (let y = 25; y < 48; y++) {
    const dx = Math.floor((y - 25) / (time === 'dawn' ? 1 : 2));
    box(8 + dx, y, 21, 1, p.light);
    box(32 + dx, y, 21, 1, p.light);
  }
  for (const [x, y] of [[2,34], [59,8], [93,34], [104,25], [141,39], [70,45]]) {
    box(x, y, 3, 1, p.shade);
    box(x + 4, y - 1, 1, 1, p.shade);
  }
  box(0, 47, 150, 3, p.trim);
  box(0, 47, 150, 1, p.shade);

  // Sash window. The sun and the city lights change with the time of day.
  box(6, 1, 51, 24, p.shade);
  box(4, 0, 51, 24, dark);
  box(5, 1, 49, 22, p.trim);
  p.sky.forEach((color, i) => box(6, 2 + 5 * i, 47, 5, color));
  const disc = ['..wwww..','.wwwwww.','wwwwwwww','wwwwwwww','wwwwwwww','wwwwwwww','.wwwwww.','..wwww..'];
  if (time === 'night') {
    stamp(39, 4, ['..ww....','.ww.....','www.....','www.....','wwww....','wwwwww.w','.wwwwww.','..wwww..'], { w: cream });
    for (const [x,y] of [[8,8],[14,4],[21,10],[25,6],[34,8],[48,3],[51,10]]) box(x,y,1,1,cream);
    stamp(17, 5, ['.w.','www','.w.'], { w: mint });
  } else {
    stamp(time === 'day' ? 39 : 13, time === 'day' ? 4 : 10, disc, { w: time === 'day' ? gold : cream });
    stamp(7, 6, ['....cccc','..cccccccc','cccccccccccccc'], { c: p.clouds });
    stamp(33, 10, ['......ccc','....ccccccc','cccccccccccccc'], { c: p.clouds });
    stamp(22, 4, ['x...x','.x.x.','..x..'], { x: p.near });
    stamp(34, 5, ['x.x','.x.'], { x: p.near });
  }
  for (const [x, w, y] of [[6,5,12],[11,4,14],[15,6,17],[21,4,13],[25,4,11],[29,6,16],[35,5,13],[40,4,15],[44,4,12],[48,5,14]]) {
    box(x,y,w,22-y,p.far);
  }
  for (const [x, w, y] of [[6,4,16],[10,5,13],[15,7,19],[22,5,15],[27,6,18],[33,5,10],[38,4,18],[42,6,16],[48,5,13]]) {
    box(x,y,w,22-y,p.near);
    for (let row = y + 1; row < 22; row += 2) {
      for (let col = x + 1; col < x + w - 1; col += 2) {
        if ((row + col * 3) % 5 < 3) box(col,row,1,1,time === 'night' ? gold : p.pane);
      }
    }
  }
  box(35, 7, 1, 3, p.near);
  box(35, 7, 1, 1, red);
  box(29, 2, 2, 20, dark);
  box(3, 22, 53, 3, ink);
  box(4, 22, 51, 1, p.edge);
  box(4, 23, 51, 1, p.wood);

  // A taped pixel-heart postcard and a small checked-off reminder.
  box(65, 7, 15, 13, p.shade);
  box(64, 6, 15, 13, ink);
  box(65, 7, 13, 11, cream);
  box(69, 5, 5, 2, p.edge);
  stamp(68, 9, ['.xx.xx.','xrrxrrx','xwrrrrx','xrrrrrx','.xrrrx.','..xrx..','...x...'], { x: ink, r: red, w: cream });
  box(83, 10, 10, 10, p.shade);
  box(82, 9, 10, 10, gold);
  box(86, 8, 2, 2, red);
  box(84, 12, 6, 1, p.trim);
  box(84, 14, 4, 1, p.trim);
  box(90, 17, 2, 2, p.wall);
  box(89, 16, 2, 2, cream);

  // Books, a tiny handheld console, and a trailing houseplant on a shelf.
  box(101, 17, 45, 4, p.shade);
  box(99, 16, 46, 3, ink);
  box(100, 16, 44, 1, p.edge);
  box(100, 17, 44, 1, p.wood);
  for (const x of [103,139]) box(x,19,2,2,p.trim);
  for (const [x,y,w,color] of [[102,6,4,red],[106,4,5,mint],[111,7,4,gold]]) {
    box(x,y,w,16-y,ink);
    box(x+1,y+1,w-2,15-y,color);
    box(x+1,y+2,w-2,1,cream);
    box(x+1,13,w-2,1,p.trim);
  }
  stamp(115, 6, ['xxx....','xwbx...','.xbx...','.xbx...','.xxbx..','..xbx..','..xbx..','..xxbx.','...xbx.','...xxxx'], { x: ink, w: cream, b: p.pane });
  stamp(123, 5, ['.xxxxxx.','xwwwwwwx','xwxxxxwx','xwxmmxwx','xwxggxwx','xwxxxxwx','xwwwwwwx','xwxwwrwx','xxxxrwwx','xwxwwwx.','.xxxxx..'], { x: dark,w: cream,m: mint,g: '52947c',r:red });
  stamp(133, 3, [
    '....xx.......','...xmgx..xxx.','.xxxmgx.xmmgx','xmmgxxgxggxx.',
    '.xgggxggxx...','..xxxxxggxxx.','.xrrrrrxgmmgx','.xwwwwwxxggx.',
    '..xrrrx..xx..','..xrrrx...x..','..xrrrx..xgx.','...xxx...xmgx',
    '..........xx.','..........x..','.........xgx.','........xmmx.',
    '.........xx..',
  ], { x: ink,m: mint,g: '52947c',r: red,w: cream });

  // Desk boards, front bevel and three contact shadows, all below the wall.
  box(0,49,150,15,ink);
  box(0,50,150,11,p.wood);
  box(0,50,150,1,p.edge);
  box(0,60,150,1,p.edge);
  box(0,61,150,2,p.grain);
  for (const [x,y,w] of [[2,54,8],[5,55,2],[34,52,6],[46,58,10],[52,57,2],[85,53,6],[96,55,3],[137,58,9],[141,52,6]]) {
    box(x,y,w,1,p.grain);
  }
  for (const x of [25,75,125]) {
    const half = x === 75 ? 14 : 10;
    box(x-half,56,2*half,1,p.grain);
    box(x-half+3,57,2*half-6,1,p.grain);
  }
  await save(time);
}

// Both themed workbenches keep the same sprite anchors as the starter room.
function workbench(box, surface, shadow, edge, indicator) {
  box(0, 49, 150, 15, dark);
  box(0, 50, 150, 11, surface);
  box(0, 50, 150, 1, edge);
  box(0, 60, 150, 1, shadow);
  for (const x of [25, 75, 125]) {
    const half = x === 75 ? 14 : 10;
    box(x - half, 56, 2 * half, 1, shadow);
    box(x - half + 3, 57, 2 * half - 6, 1, shadow);
    box(x - 19, 62, 38, 1, surface);
    box(x - 19, 62, 6, 1, indicator);
  }
  for (const x of [50,100]) {
    for (let y = 51; y < 60; y++) box(x + (x === 50 ? -1 : 1) * Math.floor((y - 51) / 3), y, 1, 1, shadow);
  }
}

{
  const { box, stamp, save } = canvas();
  const voidBlue = '191b42', lilac = 'ab9be2', violet = '625491', aqua = '68eff2';
  const hull = '536081', steel = '92a7c9', white = 'dff6ff', shade = '353856';
  box(0,0,150,64,shade);
  // Wide observation glass with the limb of a blue planet rising below.
  box(2,0,146,46,voidBlue);
  for (let y = 0; y < 21; y++) {
    const left = 36 + y * 3;
    box(left,y,38,1,'292457');
    box(left+7,y,15,1,'352c65');
  }
  for (const [x,y] of [[5,8],[10,24],[18,3],[37,26],[43,9],[47,19],[54,5],[60,24],
    [65,9],[69,2],[77,16],[80,6],[90,22],[97,4],[101,16],[111,22],[115,3],
    [133,14],[140,24],[142,6],[38,3],[88,11],[11,15],[57,16],[99,29]]) {
    box(x,y,1,1,(x+y)%2 ? white : lilac);
  }
  for (const [x,y] of [[8,5],[46,12],[71,21],[103,7],[137,19]]) {
    stamp(x,y,['.a.','awa','.a.'],{ a:lilac,w:white });
  }
  for (let x = 2; x < 148; x++) {
    const y = 30 + Math.floor((x-74)**2 / 320);
    box(x,y,1,48-y,'325092');
    box(x,y,1,2,'3885c6');
    box(x,y,1,1,aqua);
  }
  // A striped gas giant. Its ring passes behind the upper right hemisphere.
  const ring = ['.............................yyyy','.........................yyyy...y',
    '......................yyy......y.','..................yyyy........y..',
    '...............yyy..........yy...','............yyy...........yy.....',
    '.........yyy............yy.......','......yyy............yyy.........',
    '....yy............yyy............','..yy...........yyy...............',
    '.y..........yyy..................','y........yyy.....................',
    'y....yyyy........................','.yyyy............................'];
  stamp(10,8,ring,{y:gold});
  for (let y = -9; y <= 9; y++) {
    const half = Math.round(Math.sqrt(92-y*y));
    const stripe = y < -6 ? cream : y < -3 ? gold : y < -1 ? red : y < 2 ? 'ffb968' : y < 5 ? red : 'bf517c';
    box(26-half,14+y,2*half+1,1,stripe);
    box(26+half-1,14+y,2,1,'bf517c');
  }
  ring.slice(2).forEach((row,i)=>{
    const x=row.lastIndexOf('y');
    if (x<0) return;
    box(10+x-1,10+i,3,1,cream);
  });
  // A tiny astronaut on a tether, waving to the returning supply capsule.
  stamp(51,5,[
    '.....wwww......','....wwwwww.....','...wwxxxxww....','...wxabbxxw..ww',
    '...wxbbxxxw..ww','...wwxxxxww.ww.','....wwwwww.ww..','..vvwwgvwwww...',
    '.wwwvwwwww.....','.w..vrrrwr.....','....vwwwww.....','....vww.ww.....',
    '...www..www....','...vv....vv....',
  ],{w:white,v:steel,x:voidBlue,a:aqua,b:'3974ac',r:red,g:gold});
  for (const [x,y,w] of [[52,15,1],[50,16,2],[49,17,1],[48,18,1],[48,19,1],
    [48,20,1],[49,21,1],[50,22,3],[53,23,2],[55,24,1],[56,25,1],[56,26,1],[56,27,1]]) box(x,y,w,1,lilac);
  stamp(109,5,[
    '.........r.........','.........w.........','........www........',
    'bbbbbb..www..bbbbbb','baabaab.wwww.baabaab','bbbbbbwwxaxwwbbbbbb',
    'baabaab.wwww.baabaab','bbbbbb..www..bbbbbb','........vvv........',
    '........ror........','.........y.........',
  ],{r:red,o:gold,w:white,b:violet,a:aqua,x:voidBlue,v:steel,y:cream});
  // Sloped cabin struts, status lights, and an orange docking beacon.
  for (let y=0;y<49;y++) {
    const dx=Math.floor(Math.max(0,12-y)/2);
    for (const x of [dx,145-dx]) {
      box(x,y,5,1,dark);
      box(x+1,y,3,1,hull);
      box(x+1,y,1,1,steel);
    }
    if (dx) { box(0,y,dx,1,shade); box(150-dx,y,dx,1,shade); }
  }
  box(0,44,150,5,shade);
  box(0,44,150,1,steel);
  for(const x of [7,54,93,132]) {
    box(x,46,10,2,dark);
    box(x+1,46,3,1,aqua);
    box(x+6,46,2,1,red);
  }
  stamp(78,0,['hhhhhhhhhhhhhhhh','xssssssssssssssx','.xggrrxxxxmmmxx.','..xxxxxxxxxxxx..'],
    {h:hull,s:steel,x:dark,g:gold,r:red,m:mint});
  workbench(box,steel,hull,white,aqua);
  await save('orbit');
}

{
  const { box, stamp, save } = canvas();
  const abyss = '0d3548', sea = '145776', glow = '2487a1', cyan = '71efde';
  const brass = 'ba7952', bronze = '825047', coral = 'fd7968', leaf = '2daf91';
  box(0,0,150,64,abyss);
  box(0,0,150,33,sea);
  box(0,0,150,6,glow);
  // Sun shafts fade into deep water above a layered basalt reef.
  for(let y=0;y<34;y++){
    const dx=Math.floor(y/2);
    for(const x of [34,47,105]) box(x-dx,y,x===47?3:9,1,y<6?'48b7b6':y<20?glow:'1a6982');
  }
  for(const [x,y,w] of [[0,27,12],[12,32,7],[19,36,16],[35,30,8],[43,26,7],[50,36,20],
    [70,31,10],[80,36,12],[92,29,8],[100,26,8],[108,35,18],[126,31,8],[134,24,16]]) {
    box(x,y,w,49-y,'16455a');
    box(x,y,w,1,'1a6982');
  }
  // A yellow research sub illuminates a shoal. There is a duck at the controls.
  for(let y=0;y<11;y++) box(44,11+y,Math.max(1,13-2*Math.abs(5-y)),1,'378c97');
  stamp(14,4,[
    '.............xxxxx...........',
    '.............xyyyx...........',
    '.............xyxxx...........',
    '..........xxxxxyxxxxxx.......',
    '.........xyyyyyyyyyyyyxx.....',
    '........xyyyyyyxxxxxxxxyx....',
    '..xx...xyyyyyyxxaaabbbxxxyx..',
    '..xyx..xyxxxxxxabbbbbyyyxxyx.',
    '..xyxxxxxyyxyxabbbbbyxyyyxyx.',
    'xxxxyyxyxxxxyxabbbyyyyyyyxyxx',
    '..xyxxxooooooxabbbbooooyyxowx',
    '..xyx.xoooooooxbbbbbyyyyxooox',
    '..xx...xoooooooxxxxxxxxoooox.',
    '........xxxxxxxxxxxxxxxxxxx..',
    '............x.........x......',
    '..........xxxxxxxxxxxxxxx....',
  ],{x:dark,y:gold,a:cyan,b:glow,o:red,w:cream});
  for(const [x,y] of [[9,12],[12,7],[47,24],[51,20],[82,6],[111,21],[136,9],[141,17],[8,28]]){
    stamp(x,y,['.c.','c.c','.g.'],{c:cyan,g:glow});
    box(x+3,y-2,1,1,cyan);
  }
  const fish=['...r....','.rrwrr.r','rxxwrrrx','.rrwrr.r','...r....'];
  for(const [x,y] of [[57,12],[67,7],[68,17],[79,12]])stamp(x,y,fish,{x:abyss,w:cream,r:coral});
  // A pair of luminous jellyfish float above branching coral.
  const jelly=['....ggg....','..ggwwwgg..','.gwwwwwwwg.','.gwmwwwwmg.','gwwxwwwxwwg',
    'gwwwwwwwwwg','ggggggggggg','.g.g.g.g.g.','.g.g..g..g.','..g.g.g.g..','..g.g..g.g.','.g...g.g.g.'];
  stamp(101,5,jelly,{g:'ae87e2',w:'ffd4e2',m:cream,x:dark});
  stamp(120,10,jelly,{g:leaf,w:cyan,m:cream,x:dark});
  const frond=['...ll.....','..lml.....','..lml...ll','..ll...lml','l..l..lml.','ll.l..ll..',
    'ml.l.ll...','lml.ll..ll','.llll..lml','..ll..lml.','..ll.ll...','..llll....','...ll.....','...ll.....'];
  const branch=['....r.....','.r..r...r.','.r..rr..r.','.rrr.r.rr.','...rrr.r..','r...rr.r.r',
    'rr..rrrrrr','.rr..rr...','..rrrrr...','....rr....','....rr....'];
  for(const x of [2,39,95,137]) {
    stamp(x,32,frond,{l:leaf,m:mint});
    stamp(x+3,36,branch,{r:coral});
  }
  // Riveted brass pressure seal around the laboratory viewing tank.
  for(let y=0;y<49;y++) {
    const bend=Math.max(0,8-y,y-40);
    for(let x=0;x<4+bend;x++) {
      const distance=3+bend-x;
      const color=distance===0?dark:distance===1?gold:distance===2?brass:bronze;
      box(x,y,1,1,color);
      box(149-x,y,1,1,color);
    }
  }
  for(const x of [1,147])for(const y of [12,25,38])box(x,y,2,2,dark);
  box(7,0,136,1,bronze);
  box(8,1,134,1,brass);
  box(9,2,132,1,dark);
  box(7,46,136,3,bronze);
  box(8,46,134,1,gold);
  for(const x of [12,48,99,135])box(x,47,2,2,dark);
  workbench(box,'52968a','326569',cyan,gold);
  await save('reef');
}
