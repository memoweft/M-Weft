import {readFile,readdir,writeFile} from 'node:fs/promises';
import {pathToFileURL} from 'node:url';
import {resolve} from 'node:path';
const directory=new URL('../docs/changelog/',import.meta.url);
export function validateRelease(record){
  if(Object.keys(record).some(key=>!['date','versions','added','improved','fixed'].includes(key)))throw new Error('Invalid release category');
  if(!/^\d{4}-\d{2}-\d{2}$/.test(record.date)||new Date(record.date).toISOString().slice(0,10)!==record.date)throw new Error('Invalid release date');
  const entries=Object.entries(record.versions||{});
  if(!entries.length||entries.some(([audience,version])=>!['desktop','mobile'].includes(audience)||!/^\d+\.\d+\.\d+(?:-[\w.-]+)?$/.test(version||'')))throw new Error('Invalid release version');
  for(const key of ['added','improved','fixed'])if(!Array.isArray(record[key])||record[key].some(text=>typeof text!=='string'||!text.trim()||/\b(?:[A-Z][A-Z0-9]{0,8}(?:-[A-Z0-9]+)?-\d+|DSH|ui-core|DTO|IPC)\b/.test(text)))throw new Error('Invalid user-facing release item');
  return record;
}
function compareVersionsDesc(a,b){
  const split=v=>{const [core,pre='']=v.split('-',2);return [core.split('.').map(Number),pre?pre.split('.').map(part=>/^\d+$/.test(part)?Number(part):part):[]];};
  const [ac,ap]=split(a),[bc,bp]=split(b);
  for(let i=0;i<Math.max(ac.length,bc.length);i++){
    const x=ac[i]??0,y=bc[i]??0;
    if(x!==y)return y-x;
  }
  if(!ap.length&&!bp.length)return 0;
  if(!ap.length)return -1;
  if(!bp.length)return 1;
  for(let i=0;i<Math.max(ap.length,bp.length);i++){
    const x=ap[i],y=bp[i];
    if(x===y)continue;
    if(x===undefined)return 1;
    if(y===undefined)return -1;
    if(typeof x==='number'&&typeof y==='number')return y-x;
    return String(y).localeCompare(String(x));
  }
  return 0;
}
export async function buildReleaseNotes(){
  const records=[];for(const name of (await readdir(directory)).filter(name=>name.endsWith('.json')))records.push(validateRelease(JSON.parse(await readFile(new URL(name,directory),'utf8'))));
  const rows=records.flatMap(({versions,...record})=>Object.entries(versions).map(([audience,version])=>({...record,audience,version})));
  const versions=new Set();for(const row of rows){const key=`${row.audience}:${row.version}`;if(versions.has(key))throw new Error('Duplicate release version');versions.add(key);}
  rows.sort((a,b)=>compareVersionsDesc(a.version,b.version)||a.audience.localeCompare(b.audience));
  await writeFile(new URL('../src/ui-core/release-notes.js',import.meta.url),`/* Generated from docs/changelog/*.json. Run node scripts/build-release-notes.mjs. */\nglobalThis.WeftUiCore.releaseNotes = ${JSON.stringify(rows,null,2)};\n`);
}
if(process.argv[1]&&pathToFileURL(resolve(process.argv[1])).href===import.meta.url)await buildReleaseNotes();
