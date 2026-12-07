import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { test } from 'node:test';
import { resolveStorage } from '../src/config.ts';
import { Store } from '../src/store.ts';
import { tmpDir } from './helpers/fixture.ts';

const script = fileURLToPath(new URL('../scripts/maintenance.ts', import.meta.url));
test('maintenance CLI refuses live GC and performs only digest-confirmed tail repair while retaining the original', async () => {
  const root = await tmpDir('wsfp-maint');
  const {stateDir}=await resolveStorage(root,'.pi',{trusted:false});
  const store=new Store(stateDir,'session-1',{workspaceRoot:root});
  const command = (action:string,...args:string[])=>promisify(execFile)(process.execPath,[script,action,root,...args],{cwd:root,timeout:12000});
  try {
    await store.openSession();
    await store.putBlob(Buffer.from('unpublished tmp object'));
    await assert.rejects(command('gc'));
    await store.close();
    const result=JSON.parse((await command('gc')).stdout);assert.equal(result.removed,1);
    const raw='{incomplete';await fs.writeFile(store.turnsPath,raw,{mode:0o600});
    const inspected=JSON.parse((await command('inspect-tail','session-1')).stdout);
    assert.equal(inspected.validTurns,0);assert.equal(inspected.tail.offset,0);
    await assert.rejects(command('repair-tail','session-1','a'.repeat(64)));
    assert.equal(await fs.readFile(store.turnsPath,'utf8'),raw);
    const fixed=JSON.parse((await command('repair-tail','session-1',inspected.tail.digest)).stdout);
    assert.equal(await fs.readFile(fixed.backupPath,'utf8'),raw);
    assert.equal(await fs.readFile(store.turnsPath,'utf8'),'');
    assert.equal(path.dirname(fixed.backupPath),store.sessionDir);
  } finally { await store.close();await fs.rm(root,{recursive:true,force:true}); }
});
