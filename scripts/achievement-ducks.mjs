// Hand-pixelled title portraits. Run node scripts/achievement-ducks.mjs after
// installing apps/api dependencies. Each symbol is one pixel. Titles use a 36×36 grid, poses use 48×36.
import { createRequire } from 'node:module';
import { mkdir } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

const sharp = createRequire(new URL('../apps/api/package.json', import.meta.url))('sharp');
const folder = new URL('../apps/miniprogram/assets/workshop/', import.meta.url);
await mkdir(folder, { recursive: true });

const palette = {
  X: '092f2b', D: '12684b', G: '199462', g: '59c78b', m: 'fffbed',
  f: 'd6f3de', k: 'ffb62f', q: 'f07422', z: '853617', e: '5be194',
  w: 'fff9de', y: 'ffcf45', o: 'ee932e', r: 'fb5b42', R: 'aa303e',
  a: '66f0e4', b: '4aa9db', B: '245490', n: '263450', v: '9959cc',
  V: '56367f', p: 'ff77b0', P: 'b53a7f', t: 'bd7253', T: '785044',
  s: 'acc7ca', l: 'e6eff2', h: 'aeff61',
};

// All costumes use the same long bill, swept cheek feathers and dark glasses.
// Hat, clothing, lens reflections, front prop and back silhouette vary by title.
const head = [
  '.........XXXXXXXXXXXX......',
  '.......XXmmmmmmmmmmmXXX....',
  '......XmmmmmmmmmmmmmmfgX...',
  '.....XmmmmmmmmmmmmmmmffgX..',
  '.....XmmmmmmmmmmmmmmmffgX..',
  '....XXXXXXXXXXXXXXXXXXXXX..',
  '....XjjXXXXXjjXXXXXXXXfgX..',
  '.....XjXXDXmXjXXXDmmGGggXXX',
  '.....XXXXXmmXXXXXmmmmffggX.',
  '.........XXXXmmmmmmmmmfgX..',
  '.XXXXXXXXykkkXmmmmmffggXXX.',
  'XwyyyyyykyzkkXmmmffffggggX.',
  'XkkkkkkkkkkqzXmmfffffggXX..',
  '.XqzzzzzzzzqXfffffgggXX....',
  '..XqqqqqqqXXmfffgggXX......',
  '...XXXXXXXX..XgggXX........',
];

const costumes = {
  debut: {
    coat:'b', shade:'B', trim:'w', badge:'y',
    hat:[7,2,[
      '...........XXX..XXXX.',
      '..........XhgXXXhhgX.',
      '..........XggXghggX..',
      '...........XXgXXXX...',
      '............XgX......',
      '........XXXXXXXXXX...',
      '......XXaabbbbbbBBXX.',
      '.....XabbbwwwbbbbBBBX',
      '.....XbbbwwywwbbbBBBX',
      '....XXbbbbwwwbbbbBBBX',
      '..XXaaaaabbbbbbbbbBBX',
      'XXbbbbbbbbXXXXXXXXXXX',
      '.XXXXXXXXX...........',
    ]],
    front:[2,25,[
      '..XXXXXXXX..','.XwwmmmmmmX.','.XwXXXXXXmX.','.XwXhXXXXmX.',
      '.XwXhhXXXmX.','.XwXhhhXXmX.','.XwXhhXXXmX.','.XwXhXXXXmX.',
      '.XwXXXXXXmX.','.XmmmmmyrmX.','..XXXXXXXX..',
    ]],
  },
  combo: {
    coat:'r', shade:'R', trim:'y', badge:'y', lens:'y',
    back:[25,4,[
      '.......XXX','.....XXroX','...XXrroX.','.XXrrroX..','XrrrroX...',
      'XrrXXX.XXX','XrXXXXXroX','.XXrrrroX.','...XXXXX..',
    ]],
    hat:[9,3,[
      '..........XX........','.......XXXmX..XXX...','......XwmmmXXXmgX...',
      '....XXwmmmmmmggX....','...XwmmmmmmmmgggXX..','..XXXXXXXXXXXXXXXXX.',
      '.XrrrrooyyrrrrrrRRoX','.XrrroyyyrrrrrrrrRRX','XrrrrryyoyyrrrrrrRRX',
      'XXXXXXoyyXXXXXXXXXX.','......yy............','......y.............',
    ]],
    front:[1,23,[
      '.....XXXX..','....XwyyX..','...XwyoX...','..XwyoX....','.XwyyyXXXX.',
      'XwyyyyyyoX.','.XXXXyyoX..','...XyyoX...','..XyyoX....','..XyoX.....',
      '.XoX.......','..X........',
    ]],
  },
  boss: {
    coat:'v', shade:'V', trim:'y', badge:'r', lens:'p',
    back:[6,24,[
      '...XXXXXXXXXXXXXXXXXXXXX...',
      '..XppvvvVVVVVVVVVVVvvvppX..',
      '..XpvVVVVVVVVVVVVVVVVVvpX..',
      '...XVVVVVVVVVVVVVVVVVVVX...',
    ]],
    hat:[6,1,[
      '............XX.............',
      '.XX........XyyX........XX..',
      '.XwX..XX...XyrX...XX..XwX..',
      '.XwsXXyyX.XyyyyX.XyyXXswX..',
      '..XwsXyoyXyyyyyyXyoyXswX...',
      '..XwsXyyyoyyrryyoyyyXswX...',
      '...XwsXyyyrrprryyyXswX....',
      '....XwXyyyyyrryyyyyXwX.....',
      '.....XXoooyyyyyyoooXX......',
      '......XyyyyyyyyyyyyX.......',
      '......XXXXXXXXXXXXXX.......',
    ]],
    front:[2,24,[
      '...XX....','..XypX...','.XypppX..','XyppVppX.','.XypppX..',
      '..XyyX...','.XyyyyX..','..XyoX...','..XyoX...','..XyoX...','..XXXX...',
    ]],
  },
  precise: {
    coat:'n', shade:'B', trim:'a', badge:'r', lens:'a',
    hat:[10,4,[
      '......XXXXXXXXXX....','....XXssllllllssXX..','...XsllBBBBBBBBssX..',
      '..XslBBBaaaaBBBnnsX.','.XslBBaaBBBBaaBBnnX.','.XsBBBBBBBBBBBBBnnX.',
      'XXXXXXXXXXXXXXXXXXX.','XaaaaaaaaaaaBBBBBBX.','XXXXXXXXXXXXXXXXXXX.',
    ]],
    front:[7,15,[
      'XXXXXXXXXXXXXXXXXXXXXX.',
      'XabaaabaaaabaaaabbbnnX.',
      'XbaaaabaabaaabaabbnXX..',
      '.XbbbbbbbbbbbbbbnnX....',
      '..XXXXXXXXXXXXXXXX.....',
    ]],
    detail:[21,15,['..r.....','..r.....','rrwrr...','..r.....','..r.....']],
    prop:[1,24,['.XXXXXXXXX.','XrrraaarrrX','XraaaraaarX','XraXXrXXarX','XarrXXXrraX','XarrXwXrraX','XarrXXXrraX','XraXXrXXarX','XraaaraaarX','XrrraaarrrX','.XXXXXXXXX.']],
  },
  regular: {
    coat:'t', shade:'T', trim:'o', badge:'w',
    hat:[8,3,[
      '..........XXX.......','..........XTX.......','......XXXXXXXXXXX...',
      '....XXwwyyyyyyyyyXX.','..XXwyyyyyyyyyyyyooX','.XwyyyyyyyyyyyyyoooX',
      'XwyyyyyyyyyyyyyoooX.','XyyyyyyyyyyyyooooX..','.XXXoooooooooooXX...',
      '....XXXXXXXXXXX.....',
    ]],
    front:[2,23,[
      '.............','.............','.............','.............',
      '.XXXXXXXXXX..','.XwTTTTTTwXX.','.XwwwwwwswXwX','.XwrrwrrswXwX',
      '.XwwrrrwswXX.','..XwwrwwsX...','...XXXXXX....',
    ]],
    detail:[13,27,['.XXXXXXXXXXXX.','XryryryryryyrX','XrrrrrrrrrrRRX','.XXyyryryyXXX.','..XrrrX.......','..XyyyX.......','..XrrrX.......','..XXXXX.......']],
  },
  builder: {
    coat:'o', shade:'t', trim:'w', badge:'y',
    hat:[7,2,[
      '..........XXXXX......','.......XXXwyyyXXX....','......XwyXwyyyoXyX...',
      '.....XwyyXwyyyoXyyX..','....XwyyyXwyyyoXyyoX.','....XyyyyXwyyyoXyyoX.',
      '....XyyyyXwyyyoXyyoX.','....XyyyyyyyyyyyyooX.','..XXXXXXXXXXXXXXXXXXX',
      '.XwwyyyyyyyyyyyyyyyooX','XyyyyooooooooooooooooX','.XXXXXXXXXXXXXXXXXXXX',
    ]],
    front:[2,25,[
      '..XXXXXXXXXX.','.XaaabbbbbaX.','.XbwwwwwbbbX.','.XbwbbbwbbbX.',
      '.XbwwwbwwwbX.','.XbwbbbbbwbX.','.XbwwwwwwwbX.','.XbbbbbbbbbX.',
      'XwwaabbbbaXX.','XwaXXXXXXXX..','.XXX.........',
    ]],
    detail:[26,13,['.....X','....Xw','...Xyo','..XyoX','.XyoX.','XrrX..','XXX...']],
  },
  sprint: {
    coat:'r', shade:'R', trim:'w', badge:'y', lens:'o',
    hat:[8,3,[
      '.......XXXXXXXXX..........',
      '.....XXwwrrrrrrrXX.....XXX',
      '....XwrrrwwrrrrrrRX..XXwwX',
      '...XwrrrwwrrrrrrrRRXXwwsX.',
      '...XrrrwwrrrrrrrRRXwwwsX..',
      '..XrrrwwrrrrrrrrRXwwsXXX..',
      '..XrrwwrrrrrrrrrXwwwwwX...',
      '.XrrwwrrrrrrrrrrXwwssX....',
      'XyyyyyyyyyyyyyyyXwwXX.....',
      '.XXXXXXXXXXXXXXXXXX.......',
    ]],
    back:[25,19,['.......XX..','.....XXwwX.','...XXwwXXX.','..XwwXXwwX.','..XXXwwXXX.','..XwwXXwwX.','..XXXwwXX..','..XwwXX....','..XXX......','..X........']],
    front:[15,26,['XbX.....XrX','XbbX...XrrX','.XbbX.XrrX.','..XbXXXrX..','..XXyyyXX..','..XywyyoX..','..XyyoyoX..','..XyyyyoX..','...XXXXX...']],
    detail:[1,11,['.yyyyy','......','yyyy..','......','..rrr.']],
  },
  veteran: {
    coat:'D', shade:'T', trim:'s', badge:'g',
    hat:[3,2,[
      '..............XX..............',
      '.............XyoX.............',
      '...........XXwyooXX...........',
      '.........XXwyyoyoooXX.........',
      '.......XXwyyoyoyoyoooXX.......',
      '.....XXwyyoyyoyoyoyyoooXX.....',
      '...XXwyyoyyyoyoyoyyyoyoooXX...',
      '..XyyyyyyyyyyyyyyyyyyyyooooX..',
      '.XXXXXXXXXXXXXXXXXXXXXXXXXXXX.',
      'XooooooooooooooooooooooooooooX',
      '.XXXXXXXXXXXXXXXXXXXXXXXXXXXX.',
    ]],
    front:[13,23,[
      '..........XX....','.....XX..XwlX...','...XXwwXXwwsX...',
      '.XXwwwwwllssX...','XwwXXwwwllsX....','.XX.XwwllssX....',
      '....XwwllsX.....','....XwwllsX.....','.....XwllX......',
      '.....XwlX.......','......XwX.......','.......X........',
    ]],
    detail:[3,23,['..XXX..','.XwooX.','XwoXoX.','XwoXX..','.XoX...','.XoX...','.XoX...','.XoX...','.XoX...','.XoX...','.XXX...']],
  },
  studio: {
    coat:'V', shade:'n', trim:'p', badge:'a', lens:'p',
    hat:[9,2,[
      '.......XXXXXXXXX......','.....XXpppppppppXX....','....XpPXXXXXXXXXPpX...',
      '...XpX.XX..XX....XpX..','..XpX.XmX.XmX..XX.XpX.','..XpXXmmXXmmXXXgX.XpX.',
      '..XpmwmmmmmmmmggXX.XpX','..XpwmmmmmmmmmmmggXXpX','..XmmmmmmmmmmmmmgggXpX',
      '..XmmmmmmmmmmmmmgggXpX','..XmmmmmmmmmmmmmgggXpX',
    ]],
    front:[24,12,['.XXXXX.','XpppppX','XpVVVpX','XpVaVpX','XpVaVpX','XpVVVpX','XPpppPX','.XPPPX.','..XXX..']],
    detail:[5,27,['.XXXXXXXXXXXXXXXXXXXXXXXXX.','XnnannpnnynnnnnnnnnnnnnnnnX','XnnannpnnynnXXnnXXnnXXnnnnX','XanannpnnynnwwnnwwnnwwnppnX','XanapppnyynnXXnnXXnnXXnppnX','XnnnnnnnnnnnnnnnnnnnnnnnnnX','.XXXXXXXXXXXXXXXXXXXXXXXXX.']],
    prop:[2,5,['...aaaa','...a..a','...a..a','.aaa..a','aaa.aaa','.a..aa.']],
  },
  month: {
    coat:'B', shade:'V', trim:'y', badge:'p', lens:'a',
    hat:[7,1,[
      '.............XXXXXXX...',
      '............XvvVVVVvX..',
      '...........XvvVVXXXvyX.',
      '..........XvvVVVX..XyX.',
      '.........XvvVwVVX...y..',
      '........XvvVwwwVVX.....',
      '.......XvvVVVwVVVX.....',
      '......XvvVVVVVVVVVX....',
      '.....XyyyyyyyyyyyyyX...',
      '..XXXXXXXXXXXXXXXXXXXXX',
      '.XvvvvvvvvvvvvvvvvvvvvvX',
      'XVVVVVVVVVVVVVVVVVVVVVVX',
      '.XXXXXXXXXXXXXXXXXXXXXX.',
    ]],
    front:[1,23,['....yy...','..yy.....','.yy......','.yy......','.yy....y.','..yyyyy..','....y....','....X....','....X....','....X....','....X....','....X....']],
    detail:[27,23,['...y...','..ywy..','...y...','.......','y......','.......','....w..']],
  },
  author: {
    coat:'R', shade:'T', trim:'y', badge:'w', lens:'y',
    // A velvet editor's cap, a long turquoise quill and an open notebook.
    hat:[7,5,[
      '.......XXXXXXXXXXX....',
      '.....XXppprrrrrrrRXX..',
      '...XXprrrrrrrrrrrRRRX.',
      '..XprrrrrrrrrrrrRRRRX.',
      '.XrrrrrrrrrrrrRRRRRX..',
      '..XXXRRRRRRRRRRRRRX...',
      '.....XyyyyyyyyyyyoX...',
      '.....XXXXXXXXXXXXXX...',
    ]],
    front:[2,25,[
      '.XXXXXXX.XXXXXXX.',
      'XwwwwwwXwXwwwwwmX',
      'XwTTTTwXwXwTTTwmX',
      'XwwwwwwXwXwwwwwmX',
      'XwTTTwwXwXwTTwwmX',
      'XwwwwwwXwXwwwwwmX',
      'XwTTwwmXwXwwwwmmX',
      'XmmmmmmXwXmmmmmmX',
      'XRRRRRRRXRRRRRRRX',
      '.XXXXXXXXXXXXXXX.',
    ]],
    detail:[24,1,[
      '........XXX','......XXwaX','.....XwwaaX','....XwaaabX',
      '....XwaabX.','...XwaabXX.','...XwabaX..','..XwabbbX..',
      '..XaabXX...','.XabbX.....','.XybX......','XyoX.......','XXX........',
    ]],
  },
  neighbor: {
    coat:'B', shade:'n', trim:'b', badge:'y',
    // The post cap carries a gold wing. The letter bears a red heart seal.
    hat:[6,4,[
      '......XXXXXXXXXXXXXX...',
      '....XXaabbbbbbbbbbbbXX.',
      '...XabbbbyyyyyybbbbbbBX',
      '...XbbbbbbyyyybbbbbbBBX',
      '....XbbbbbbyybbbbbbBBX.',
      '....XBBBBBBBBBBBBBBBBX.',
      '....XyyyyyyyyyyyyyyyoX.',
      '..XXXXXXXXXXXXXXXnnnnX.',
      '.XbbbbbbbbbbBBXXXXXXXX.',
      'XBBBBBBBBBBBXX.........',
      '.XXXXXXXXXXX...........',
    ]],
    detail:[18,25,[
      '........XyoX','.......XyoX.','......XyoX..','.....XyoX...',
      '....XyoX....','...XyoX.....','..XyoX......','.XyoX.......','XyoX........',
    ]],
    front:[1,25,[
      'XXXXXXXXXXXXXXXXX','XwwwwwwwwwwwwwwwX','XsXXwwwwwwwwwXXsX',
      'XwswXXrrwrrXXwswX','XwwwwrrrrrrrwwwwX','XwwwwwrrrrrwwwwwX',
      'XwwwXXwrrrwXXwwwX','XwXXwwwwrwwwwXXwX','XsssssssssssssssX','XXXXXXXXXXXXXXXXX',
    ]],
  },
};

function portrait(width) {
  const height = 36;
  const grid = Array.from({length:height},()=>Array(width).fill('.'));
  function stamp(x,y,rows,colors={}) {
    rows.forEach((row,j)=>[...row].forEach((key,i)=>{
      if(key==='.') return;
      const color=colors[key] || key;
      if(!palette[color] || !grid[y+j] || grid[y+j][x+i]===undefined) throw Error('Invalid portrait pixel '+key+' '+(x+i)+','+(y+j));
      grid[y+j][x+i]=color;
    }));
  }
  async function save(name, flip = false) {
    if (flip) grid.forEach(row => row.reverse());
    // A pale keyline keeps dark sunglasses and silhouettes legible on the navy HUD.
    const pixels=Buffer.alloc(width*height*4);
    grid.forEach((row,y)=>row.forEach((key,x)=>{
      if(key==='.' && [grid[y-1]?.[x],grid[y+1]?.[x],row[x-1],row[x+1]].some(k=>k && k!=='.')) key='f';
      if(key!=='.') pixels.write(palette[key]+'ff',(y*width+x)*4,'hex');
    }));
    await sharp(pixels,{raw:{width,height,channels:4}})
      .resize(width * 4,height * 4,{kernel:'nearest'}).png({palette:true})
      .toFile(fileURLToPath(new URL(name+'.png',folder)));
  }
  return { stamp, save };
}

for (const [id, costume] of Object.entries(costumes)) {
  const { stamp, save } = portrait(36);
  if(costume.back) stamp(...costume.back);
  stamp(8,24,[
    '......XXXXXXXXXXXX........','....XXttccccccccttXX......',
    '...XccttcccccccttcccX.....','..XcccssttcccttssccccX....',
    '.XcccscsstttttsscsccccX...','XccccsccccckcccccscccccX..',
    'XcccssccccckcccccsscccsX..','XccsscccccckccccccsscssX..',
    'XcssccccccckcccccccssssX..','XssssssssssssssssssssssX..',
    '.XXXXXXXXXXXXXXXXXXXXXX...',
  ],{c:costume.coat,s:costume.shade,t:costume.trim,k:costume.badge});
  stamp(4,10,head,{j:costume.lens || 'a'});
  stamp(...costume.hat);
  for(const key of ['front','detail','prop']) if(costume[key]) stamp(...costume[key]);
  await save('duck-' + id);
}

// The default green fedora and striped tie stay recognisable across the four
// wider poses. Work and feedback face right, as in the original illustrations.
const fedora = [
  '..........XXXXXXXXXX....',
  '.........XmmmmmmmmmmX...',
  '........XmmmmmDmmmmmfX..',
  '.......XmmmmmmDDGmmmfX..',
  '.......XmmmmmmmmmmmffgX.',
  '......XGmmmmmmmmmmfffgX.',
  '......XGDDDDDDDDDDDDDGX.',
  '...XXXXGGeeeeeeeeeeeeGX.',
  '..XmmmmmmmmmmfffffggggXX',
  '.XGGGGGGGGGGGGGGGGGGGGGX',
  '..XXXXXXXXXXXXXXXXXXXXX.',
];
const vest = [
  '.......XXXXXXXXXXXX.......',
  '.....XXmmmmmffmmmmfXX.....',
  '....XGDXmmmmXXmmmfXDGX....',
  '...XGDDDXmmXegXmfXDDDGX...',
  '..XmfDDDDXXGmgGXXDDDDffX..',
  '.XmmfDDDDDXgmGgXDDDDDfmfX.',
  '.XmmfDDDDXgmmGgeXDDDDfmfX.',
  'XmmfgDDDDXmmGgeGXDDDDfffgX',
  'XmfggDDDDXGgeGmmXDDDDffggX',
  'XfggGDDDDDXGmmmXDDDDDGgggX',
  '.XXXDDDDDDDXggXDDDDDDXXXX.',
  '...XXXXXXXXXXXXXXXXXXXX...',
];
const hand = [
  '..XXXXXX..','.XmmmmmfX.','XmmmmmmffX','XmmXmXmffX','XmfXfXfggX','.XXXXXXXX.',
];

for (const pose of ['programmer', 'ready', 'celebrate', 'feedback']) {
  const { stamp, save } = portrait(48);
  const x = { programmer: 7, ready: 5, celebrate: 13, feedback: 3 }[pose];
  stamp(x+4,23,vest);
  stamp(x,9,head,{j:'a'});
  stamp(x+4,2,fedora);
  if (pose === 'ready') {
    // One wing tips the brim, the other rests by the vest.
    stamp(29,8,[
      '.............','.............','..XXXXX......','.XmmmmfX.....',
      'XmmmmmmmX....','XmmXXXXmfX...','.XXmmXmmfX...','..XmfXmfgX...',
      '..XgXfgggX...','..XgggggfX...','...XXXmmmfX..','.....XmmmfgX.',
      '.....XmmmfgX.','.....XmmffgX.','....XmmffggX.','...XmmffggX..',
      '..XmmffggX...','.XmmffggX....','XmmffggX.....','XmffggX......',
      'XffggX.......','XgggX........','.XXX.........',
    ]);
  } else if (pose === 'celebrate') {
    // Open smile under the bill, raised fist and two golden glints.
    stamp(x+4,20,[
      '.........X','........zX','zzzzzzzzRX','.qRrrrRRX.','..XqqqqX..','...XXXX...',
    ]);
    stamp(2,12,[
      '....XXXXXX..........','...XmmmmmmX.........','..XmmXmXmfmX........',
      '.XmXmmXmXffX........','.XmmXXmfXfgX........','.XmXmmffggX.........',
      '.XmfXffggX..........','..XffgggX...........','...XmmfgX...........',
      '...XmmfgX...........','...XmmfgX...........','....XmmfgX..........',
      '....XmmffgX.........','.....XmmffgX........','.....XmmmffgX.......',
      '......XmmmffgX......','.......XmmmmffXXX...','........XmmmffffgX..',
      '.........XffffgggX..','..........XgggggX...','...........XXXXX....',
    ]);
    stamp(3,4,['.......y...','......ywy..','...y...y...','..ywy......','.ywwwy.....','..ywy......','...y.......']);
  } else if (pose === 'programmer') {
    // Terminal, striped coffee mug, hands and keyboard.
    stamp(1,20,['..s.......','.s........','..s.......','..........',
      '.XXXXXXXXX','XXmmmmmmmX','XmmXyyyyyX','XmmXoooooX','XXXXmmmmfX','...XmmmffX','...XffffgX','....XXXXX.']);
    stamp(9,30,['.XXXXXXXXXXXXXXXXXXXXXXXXX.','XlXlXlXlXlXlXlXlXlXlXlXlXlX','XwssssswwwwwwwwwwsssssssswX','XgggggggggggggggggggggggggX','.XXXXXXXXXXXXXXXXXXXXXXXXX.']);
    stamp(12,26,hand);
    stamp(24,26,hand);
    stamp(33,21,['.XXXXXXXXXXXX.','.XmmmmmmmmmmX.','.XmXXXXXXXXmX.','.XmXDDDDDDXmX.',
      '.XmXDDDDhDXmX.','.XmXDDDhDDXmX.','.XmXDDhDDDXmX.','.XmXDDDhDDXmX.',
      '.XmXhhDDhDXmX.','.XmXDDDDDDXmX.','.XmXXXXXXXXmX.','XmmmmmmmmmmmmX',
      'XggggggggggggX','XXXXXXXXXXXXXX']);
  } else {
    // Posting a bright paper note into the suggestion box.
    stamp(8,29,hand);
    stamp(27,20,['.........XXXXXXXX..','........XmmmmmmmfX.','.......XmmmmmmffgX.',
      '......XmmmffggggX..','.....XmmmfgXXXXX...','....XmmmfgX........',
      '...XmmmfgX.........','..XmmmfgX..........','.XmmmfgX...........',
      'XmmmfgX............','XffggX.............','.XXX...............']);
    stamp(32,27,['.XXXXXXXXXXXX.','XgXXXXXXXXXXgX','XeeeeeeeeeeeeX','XGmmmmmmmmmmGX',
      'XGwwwwwwwwwwGX','XGmmmmmmmmmmGX','XGGGGGGGGGGGGX','XXXXXXXXXXXXXX']);
    stamp(34,19,['XXXXXXXXXX','XwyyyyyyoX','XyyyyyyyoX','XyTTTTTyoX','XyyyyyyyoX','XyyyTTTyoX','XyyyyyyyoX','XyyyyyyyoX','XooooooooX','XXXXXXXXXX']);
    stamp(35,16,hand);
  }
  await save('maya-' + pose, pose === 'programmer' || pose === 'feedback');
}
