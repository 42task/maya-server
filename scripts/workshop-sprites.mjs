// Run with node scripts/workshop-sprites.mjs after installing apps/api dependencies.
// One character = one pixel. Align every collectible to the desk at row 30.
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { mkdir } from 'node:fs/promises';

const sharp = createRequire(new URL('../apps/api/package.json', import.meta.url))('sharp');
const directory = new URL('../apps/miniprogram/assets/workshop/', import.meta.url);
await mkdir(directory, { recursive: true });

const colors = {
  X: '082f22', D: '22533b', G: '45965c', g: '80cf74', m: 'cff5bd',
  w: 'fffce3', y: 'ffe076', o: 'efa744', r: 'f77951', b: '71d6c4',
};
const sprites = {
  'lamp-1': `
.......XXXXX
.......XmgGX
.....XXXXXXXXX
....XmggggggGGX
...XmgggggggGGGX
...XgggggggGGGGX
..XmmmmmmmmmmmmmX
..XXXXXXXXXXXXXXX
.......XwyyoX
.......XXXXX
........XmX
........XmX
........XmX
........XmX
........XmX
........XmX
......XXXXXXX
.....XmggggGGX
....XmmmmgggGGX
....XXXXXXXXXXX
`,
  'lamp-2': `
...........XXXXX
..........XmggGGX
.........XXmggGGXX
........XwmmmmggGGX
.......XwmggggggGGGX
......XXmggggggGGGGX
.....XmXggggggGGGGGGX
....XmXXmmmmmmmmmmmmX
...XmX.XXXXXXXXXXXXXX
..XXXX......XwyyoX
.XwmgGX......XooX
.XmggGX.......XX
..XXXX.............y
...XmgX...y....y...y
....XmgX.y.....y
.....XmgX
......XmgX
.......XmgX
........XmgX
.......XXXXXX
.....XXmmmmggXX
....XmggggggGGGX
....XmmmmmmmgyrX
....XXXXXXXXXXXX
`,
  'lamp-3': `
..............X...X...X
.............XyX.XyX.XyX
.............XwyXyyyXyoX
..............XyyyyyooX
.......y......XoooooooX
......ywy....XXXXXXXXXXX
.......y....XwwmmmmmmgggX
...........XwmmmmmmmmmgggX
.......XXXXmmmmXXXXXXXXXXX
......XwyoXmmmmXwwXXXwwXXX
.....XwyXXXmmmmXXXXXmmmmgXXXX
....XwyX..XgmmmmmmmXyyyyyyyooX
...XwyX...XggmmmmmmXXXXXXXXXX
..XXXXX...XwwwwyyyyyyyyyyyoX
.XwyyooX..XXXXXXXXXXXXXXXXXX
.XwyXyoX.......XwwyyyoX
.XyyoooX........XyyooX
..XXXXX..........XXXX......y
...XwyX...................ywy
....XwyX.....y.....y.......y
.....XwyX...ywy....w
......XwyX...y.....y
.......XwyX
........XXXXXX
......XXwwyyooXX
.....XmggggggggGX
....XmggggyyyyggGX
....XwwyyyyyyyyyoX
....XXXXXXXXXXXXXX
`,
  'screen-1': `
..XXXXXXXXXXXXXXXXXXXX
.XwwmmmmmmmmmmmmmmmmggX
.XwggggggggggggggggggGX
.XmgXXXXXXXXXXXXXXXXgGX
.XmgXDDDDDDDDDDDDDDXgGX
.XmgXDDmDDDDDDDDDDDXgGX
.XmgXDDDmDDDDDDDDDDXgGX
.XmgXDDDDmDDDDDDDDDXgGX
.XmgXDDDmDDDDDDDDDDXgGX
.XmgXDDmDDDmmmmDDDDXgGX
.XmgXDDDDDDDDDDDDDDXgGX
.XmgXXXXXXXXXXXXXXXXgGX
.XmmmmmmmmmmmmmmmmmmmGX
.XgggggggggggggggXXyyGX
..XXXXXXXXXXXXXXXXXXXX
........XgGGGGGX
.......XmmmmgggGX
......XXXXXXXXXXXX
`,
  'screen-2': `
.XXXXXXXXXXXXXXXXXXXXXXXXXXXX
XwmmmmmmmmmmmmmmmmmmmmmmmmgggX
XmXXXXXXXXXXXXXXXXXXXXXXXXXXGX
XmXDDDDDDDDDDDDDDDDDDDDDDDDXGX
XmXDbDDDDDDDDDDDDDDDDDDDDDDXGX
XmXDDbDDDDDDDDDDDDDDDDDDDDDXGX
XmXDDDDmmmmmmmmmmmmmmmmDDDDXGX
XmXDDDDmwmmmmmDDmwmmmmDDDDDXGX
XmXDDDDDmwmmmDDDDmwmmDDDDDDXGX
XmXDDDDDmmmmDDDDDDmmmDDDDDDXGX
XmXDDDDDDDDDDDDDDDDDDDDDDDDXGX
XmXDDDDDDDDmDDDDDDmDDDDDDDDXGX
XmXDDDDDDDDDmmmmmmDDDDDDDDDXGX
XmXDDDDDDDDDDDDDDDDDDDDDDDDXGX
XmXXXXXXXXXXXXXXXXXXXXXXXXXXGX
XmmmmmmmmmmmmmmmmmmmmmmmmmyygX
.XXXXXXXXXXXXXXXXXXXXXXXXXXXX
............XmggGX
............XmggGX
.........XXXmmmmggXXX
........XmmmmggggggGGX
........XXXXXXXXXXXXXX
`,
  'screen-3': `
...........X....X....X
..........XyX..XyX..XyX
..........XwyXXyyyXXyoX
....y......XwyyyyyyyooX......y
...ywy.....XyyyyyyyyooX.....ywy
....y......XoooooooooX......y
.XXXXXXXXXXXXXXXXXXXXXXXXXXXXXX
XwwyyyyyyyyyyyyyyyyyyyyyyyyyyooX
XyXXXXXXXXXXXXXXXXXXXXXXXXXXXXoX
XyXDDDDDDDDDDmmmmmmmDDDDDDDDDXoX
XyXDbDDDDDDDmmmmmmgggDDDDDDDDXoX
XyXDDbDDDDDmmmmmmmmmggDDDDDDDXoX
XyXDDDDDDgggggggggggggggDDDDDXoX
XyXDDDDDDDDDmmmmmmmmggDDDDDDDXoX
XyXDDDDDDXXXXXXXXXXXXXgDDDDDDXoX
XyXDDDDDDXwwXXmXwwXXmmgDDDDDDXoX
XyXDDDDDDmXXXmmmXXXmmmgDDDDyDXoX
XyXDDDyyyyyyyyymmmmmmmgDDDDDDXoX
XyXDDDDoooooooommmmmmggDDDDDDXoX
XyXDDDDDDDDDmmmmmmmmggDDDDDDDXoX
XyXDDDDDDDDDDggggggggDDDDDDDDXoX
XyXXXXXXXXXXXXXXXXXXXXXXXXXXXXoX
XwwyyyyyyyyyyyyyyyyyyyyyyygrryoX
.XXXXXXXXXXXXXXXXXXXXXXXXXXXXXX
............XwyoooGX
............XwyoooGX
........XXXXyyyyooooXXXX
.......XwwyyyyyyyyyyyyooX
.......XXXXXXXXXXXXXXXXXX
`,
  'plant-1': `
..........XXXXX
.XXXXX...XmgggX
.XmgggX.XmgGGGX
.XggGggXXgGGGX
..XggGgXgGXXX
...XXXXXgX
.......XgX
.......XgX
.XXXXXXXXXXXXXX
.XwwmmmmmmmmggX
.XggggggggggGGX
..XXXXXXXXXXXX
..XwmmmmmmmgGX
..XwmmmmmmmgGX
...XmmmmmmgGX
...XggggggGGX
....XXXXXXXX
`,
  'plant-2': `
.........XXXX
........XwyyyX
......XXXwyyyXXX
.....XwyyXXXXyyoX
.....XwyXrrooXyoX
......XXyrrooXXX
......XyyXXXXyoX
......XyyoXXyooX
.......XXXggXXX
..........XgX..XXXXX
..XXXXX...XgX.XmgggX
..XmgggX..XgXXmgGGGX
..XgmmggX.XgXggGGGX
...XggmgGXXgXgGGXX
....XXggGGXgXXXX
......XXXXXgX
..XXXXXXXXXXXXXXXXX
..XwwmmmmmmmmmmgggX
..XggggggggggggGGGX
...XXXXXXXXXXXXXXX
...XwmmXmmmmmXmgGX
...XwmmXmmmmmXmgGX
....XmmmmoyommgGX
....XggggggggGGGX
.....XXXXXXXXXXX
`,
  'plant-3': `
............XXXX
...........XwyyyX
.........XXXwyyyXXX
...y....XwyyXXXXyyoX
..ywy...XwyXrrooXyoX
...y.....XXyrrooXXX
.........XyyXXXXyoX...y
....XXX..XyyoXXyooX..ywy
...XwrrX..XXXgGXXX....y
.XXXwrrXXX..XgGX...XXX
XwrrXyyXrrX.XgGX..XwrrX
XrrrXyoXrrX.XgGXXXXwrrXXX
.XXrrXXrrX..XgGXwrrXyyXrrX
..XrrXXrrX..XgGXrrrXyoXrrX
...XXggXX...XgGXXXrrXXrrX
.XXXXgGXXXXXXgGX.XrrXXrrX
.XmggggXXmggXgGXggXXggXX
..XmmgggGXmgXgXggGGgggggX
...XggggGGXgggGGGgggmmgX
....XXXggGGGgGGGGggggXX
.......XXXXXgGGXXXXXX
....XXXXXXXXXXXXXXXXXXX
....XwwyyyyyyyyyyyyyooX
....XyyyyoooooooooooooX
.....XXXXXXXXXXXXXXXXX
.....XwmXXXXXXXXXXXggX
.....XwmXwwXXmXwwXXggX
......XmmXXXmmmXXXggX
......XmmmmoyyyommgGX
......XyyyyyyyyyyyooX
.......XXXXXXXXXXXXX
`,
};

for (const [name, pattern] of Object.entries(sprites)) {
  const rows = pattern.trim().split('\n');
  const left = Math.floor((32 - Math.max(...rows.map(row => row.length))) / 2);
  const top = 31 - rows.length;
  if (left < 0 || top < 0) throw Error(name);
  const data = Buffer.alloc(32 * 32 * 4);
  rows.forEach((row, y) => [...row].forEach((color, x) => {
    if (color === '.') return;
    if (!colors[color]) throw Error(name + ' invalid pixel ' + color);
    data.write(colors[color] + 'ff', ((y + top) * 32 + x + left) * 4, 'hex');
  }));
  await sharp(data, { raw: { width: 32, height: 32, channels: 4 } })
    .resize(96, 96, { kernel: 'nearest' }).png({ palette: true })
    .toFile(fileURLToPath(new URL(name + '.png', directory)));
}
