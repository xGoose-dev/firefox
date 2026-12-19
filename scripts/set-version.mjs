// Refresh bundled skills and change Firefox release versions.
import {execFileSync} from 'node:child_process';
import {readFile,writeFile} from 'node:fs/promises';
import {fileURLToPath} from 'node:url';
import {resolve} from 'node:path';
const version=process.argv[2];
if(!/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(version??'')||version==='0.0.0'||version.split('.').some(n=>Number(n)>65535)){
  throw new Error('Usage: node scripts/set-version.mjs 0.2.9 (numeric Firefox version)');
}
const root=fileURLToPath(new URL('../',import.meta.url));
const files=['package.json','apps/firefox/package.json','apps/firefox/static/manifest.json','package-lock.json'];
const docs=await Promise.all(files.map(async file=>[file,JSON.parse(await readFile(resolve(root,file),'utf8'))]));
execFileSync('python3',[resolve(root,'scripts/sync-builtin-skills.py'),'--upstream',root],{stdio:'inherit'});
for(const [file,doc] of docs){
  doc.version=version;
  if(file==='package-lock.json'){
    doc.packages[''].version=version;
    doc.packages['apps/firefox'].version=version;
  }
}
for(const [file,doc] of docs)await writeFile(resolve(root,file),JSON.stringify(doc,null,2)+'\n');
console.log(`Firefox release version set to ${version}.`);
