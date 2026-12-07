import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { makePlainGit, makeRepoWorkspace, write } from "./helpers/fixture.ts";
import { createHarness, type Harness, type HarnessOptions } from "./helpers/harness.ts";

async function fixture(opts: Omit<HarnessOptions, 'cwd'>, fn: (h: Harness, root: string) => Promise<void>) {
  const { root } = await makePlainGit();
  const h = await createHarness({ cwd: root, ...opts });
  try { assert.ok(h.state()?.ready, h.state()?.reason); await fn(h, root); }
  finally { await h.fire('session_shutdown', {}); await fs.rm(root, { recursive: true, force: true }); }
}
const exclusive = { settings: { treeRestore: true } };
const content = (p: string) => fs.readFile(path.join(p, 'a.c'), 'utf8');

test('untrusted session refuses even storage initialization', async () => {
  const {root}=await makePlainGit();
  try {
    const h=await createHarness({cwd:root,trusted:false});assert.equal(h.state()!.ready,false);
    assert.match(h.state()!.reason!, /信任|trust/i);
    await assert.rejects(fs.stat(path.join(root,'.pi','agent','state')), {code:'ENOENT'});
    await h.fire('session_shutdown',{});
  } finally {await fs.rm(root,{recursive:true,force:true});}
});

test('same prompt twice binds distinct real entries, including null parent; redo returns the same IDs', () => fixture(exclusive, async (h, root) => {
  await h.runTurn('same', () => write(root, 'a.c', 'one'));
  await h.runTurn('same', () => write(root, 'a.c', 'two'));
  const [one,two] = h.state()!.turns;
  const users = h.entries.filter((e) => e.message?.role === 'user');
  assert.deepEqual([one.userEntryId, two.userEntryId], users.map((e) => e.id));
  assert.equal(users[0].parentId, null);
  await h.command('workspace-history', 'undo --with-conversation');
  assert.equal(await content(root), 'one');
  assert.ok(h.branch(h.leafId).some(e => e.id === one.finalLeafId));
  assert.ok(!h.branch(h.leafId).some(e => e.id === two.userEntryId));
  await h.command('workspace-history','redo');
  assert.equal(await content(root), 'two');
  assert.ok(h.branch(h.leafId).some(e => e.id === two.finalLeafId));
}));

test('tree recovery is opt-in; a known competing extension also blocks explicit conversation navigation', async () => {
  for (const opts of [{}, {...exclusive, otherCommands:['undo-cleanup']}]) await fixture(opts, async (h, root) => {
    await h.runTurn('edit', () => write(root,'a.c','new'));
    const user = h.state()!.turns[0].userEntryId;
    const leaf = h.leafId;
    await h.command('workspace-history','undo --with-conversation');
    assert.equal(h.leafId,leaf); assert.equal(await content(root),'new');
    await h.ctx.navigateTree(user);
    assert.equal(h.leafId,null); assert.equal(await content(root),'new');
  });
});

test('a cancelled before-tree plan cannot leak into the next navigation', () => fixture(exclusive, async (h,root) => {
  await h.runTurn('one', () => write(root,'a.c','one'));
  await h.runTurn('two', () => write(root,'a.c','two'));
  const [one,two]=h.state()!.turns;
  const old=h.leafId;
  await h.fire('session_before_tree',{ preparation:{oldLeafId:old,targetId:one.userEntryId},signal:new AbortController().signal });
  // No after event: a different extension cancelled A. B moves only one turn.
  await h.ctx.navigateTree(two.userEntryId);
  assert.equal(await content(root),'one');
  await h.fire('session_tree',{oldLeafId:old,newLeafId:null});
  assert.equal(await content(root),'one');
}));

test('unknown or mismatched after-tree destination never authorizes a file write', () => fixture(exclusive, async (h,root) => {
  await h.runTurn('edit',()=>write(root,'a.c','new'));
  const t=h.state()!.turns[0];
  await h.fire('session_before_tree',{preparation:{oldLeafId:h.leafId,targetId:t.userEntryId},signal:new AbortController().signal});
  await h.fire('session_tree',{oldLeafId:h.leafId,newLeafId:t.finalLeafId});
  assert.equal(await content(root),'new');
}));

test('a new input invalidates a redo stack even when its file contents happen to match', () => fixture(exclusive, async (h,root) => {
  await h.runTurn('edit',()=>write(root,'a.c','first'));
  await h.command('undo','--with-conversation');
  await h.runTurn('unrelated');
  await h.command('redo');
  assert.equal(await content(root),'int a;\n'); assert.equal(h.state()!.redo.length,0);
}));

test('custom input only restores files; a missing trigger does not borrow an old user', () => fixture(exclusive, async (h,root) => {
  await h.runTurn('old');
  await h.fire('before_agent_start',{messageType:'custom',message:{role:'custom',content:'action'}});
  const trigger=h.addEntry({type:'custom_message'});
  await h.fire('tool_call',{}); await write(root,'a.c','custom'); h.addAssistant();
  await h.fire('agent_settled',{aborted:true});
  const turn=h.state()!.turns[0];assert.equal(turn.userEntryId,trigger.id);assert.equal(turn.canUndoConversation,false);
  await h.command('undo','--with-conversation');assert.equal(await content(root),'custom');
  await h.fire('before_agent_start',{messageType:'user',prompt:'never appended'});
  await h.fire('tool_call',{});await write(root,'a.c','unbound');h.addAssistant();await h.fire('agent_settled',{aborted:true});
  assert.equal(h.state()!.turns.length,1);
}));

test('repo root allowlist is files-only and revocation before redo cannot silently partially replay a turn', async () => {
  const {root} = await makeRepoWorkspace(['app/core']);
  const settings = (names: string[]) => write(root,'.pi/settings.json',JSON.stringify({workspaceHistoryForPi:{rootFiles:names}}));
  await settings(['build_f136.sh']); await write(root,'build_f136.sh','v0'); await write(root,'unlisted.txt','old');
  const h = await createHarness({cwd:root});
  try {
    assert.ok(h.state()!.ready, h.state()!.reason);
    await h.runTurn('root + source', async()=>{await write(root,'build_f136.sh','v1'); await write(root,'app/core/main.c','one'); await write(root,'unlisted.txt','new');});
    const t = h.state()!.turns[0]; assert.deepEqual(t.projects.map(p=>p.project).sort(),['','app/core']);
    await h.command('undo','--files-only');
    const read = (p: string) => fs.readFile(path.join(root,p),'utf8');
    assert.equal(await read('build_f136.sh'),'v0');assert.equal(await read('app/core/main.c'),'int app_core;\n');assert.equal(await read('unlisted.txt'),'new');
    await settings([]); await h.command('redo');
    assert.equal(await read('build_f136.sh'),'v0');assert.equal(await read('app/core/main.c'),'int app_core;\n');assert.equal(h.state()!.redo.length,1);
  } finally {await h.fire('session_shutdown',{});await fs.rm(root,{recursive:true,force:true});}
});

test('if navigation succeeds and an editor saves before the file phase, keep the edit and report partial, no redo', () => fixture(exclusive, async (h,root) => {
  await h.runTurn('edit',()=>write(root,'a.c','one'));const t=h.state()!.turns[0];
  const go=h.ctx.navigateTree;
  h.ctx.navigateTree=async (...args)=>{const r=await go(...args);await write(root,'a.c','external');return r;};
  await h.command('undo','--with-conversation');
  assert.equal(await content(root),'external');assert.equal(h.state()!.redo.length,0);assert.ok(!h.branch(h.leafId).some(e=>e.id===t.userEntryId));
  assert.match(h.log.map(x=>x.message).join('\n'),/对话已移动|Conversation moved/);
}));
