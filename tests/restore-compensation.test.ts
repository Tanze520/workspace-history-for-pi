import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import { test } from "node:test";
import { applySteps, recoverJournal, stepsForTurn } from "../src/restore.ts";
import { createHarness } from "./helpers/harness.ts";
import { makePlainGit, read, write } from "./helpers/fixture.ts";

test("v3 compensates an applied prefix when durable progress fails", async () => {
  const { root } = await makePlainGit();
  await write(root, "b.c", "old b\n");
  const h = await createHarness({ cwd: root });
  try {
    await h.runTurn("edit two", async () => {
      await write(root, "a.c", "agent a\n");
      await write(root, "b.c", "agent b\n");
    });
    const st = h.state()!;
    const store = st.store!;
    const steps = stepsForTurn(st.turns[0], "undo", st.scope!);
    const original = store.writeJournal.bind(store);
    store.writeJournal = async (journal) => {
      if (journal.version === 3 && journal.phase === "apply" && journal.done === 1) throw new Error("injected progress failure");
      await original(journal);
    };

    const files = steps.flatMap((step) => step.files);
    assert.equal(files.length, 2);
    await assert.rejects(applySteps(steps, st.scope!, store, { compensateOnFailure: true }), /补偿|compensated/);
    for (const file of files) {
      assert.equal(await read(root, file.path), (await store.getBlob(file.after!)).toString());
    }
    assert.equal(await store.readJournal(), null);
    assert.equal(h.state()!.redo.length, 0);
  } finally {
    await h.fire("session_shutdown", {});
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("v3 never compensates or clears a replacement transaction", async () => {
  const { root } = await makePlainGit();
  const h = await createHarness({ cwd: root });
  try {
    await h.runTurn("edit", () => write(root, "a.c", "agent\n"));
    const st = h.state()!;
    const store = st.store!;
    const steps = stepsForTurn(st.turns[0], "undo", st.scope!);
    const original = store.writeJournal.bind(store);
    store.writeJournal = async (journal) => {
      if (journal.version === 3 && journal.phase === "apply" && journal.done === 1) {
        await store.clearJournal(journal.txId);
        await store.beginJournal({ ...journal, txId: "replacement-transaction", done: 0 });
        throw new Error("injected CAS failure");
      }
      await original(journal);
    };
    await assert.rejects(applySteps(steps, st.scope!, store, { compensateOnFailure: true }), /injected CAS failure/);
    assert.equal((await store.readJournal())?.txId, "replacement-transaction");
    assert.equal(await read(root, "a.c"), "int a;\n");
  } finally {
    await h.fire("session_shutdown", {});
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("v3 marks compensating before handling a conflict on the first operation", async () => {
  const { root } = await makePlainGit();
  const h = await createHarness({ cwd: root });
  try {
    await h.runTurn("edit", () => write(root, "a.c", "agent\n"));
    const st = h.state()!;
    const store = st.store!;
    const steps = stepsForTurn(st.turns[0], "undo", st.scope!);
    const original = store.beginJournal.bind(store);
    store.beginJournal = async (journal) => {
      await original(journal);
      await write(root, "a.c", "external\n");
    };
    await assert.rejects(applySteps(steps, st.scope!, store, { compensateOnFailure: true }), /不一致|modified/);
    assert.equal(await read(root, "a.c"), "external\n");
    assert.equal((await store.readJournal())?.phase, "compensating");
  } finally {
    await h.fire("session_shutdown", {});
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("v3 compensation refuses a third-party edit and preserves a compensating journal", async () => {
  const { root } = await makePlainGit();
  await write(root, "b.c", "old b\n");
  const h = await createHarness({ cwd: root });
  try {
    await h.runTurn("edit two", async () => {
      await write(root, "a.c", "agent a\n");
      await write(root, "b.c", "agent b\n");
    });
    const st = h.state()!;
    const store = st.store!;
    const steps = stepsForTurn(st.turns[0], "undo", st.scope!);
    const original = store.writeJournal.bind(store);
    store.writeJournal = async (journal) => {
      if (journal.version === 3 && journal.phase === "apply" && journal.done === 1) {
        await original(journal);
        await write(root, steps[0].files[0].path, "external\n");
        throw new Error("injected failure after external edit");
      }
      await original(journal);
    };

    await assert.rejects(applySteps(steps, st.scope!, store, { compensateOnFailure: true }), /不一致|modified/);
    assert.equal(await read(root, steps[0].files[0].path), "external\n");
    const journal = await store.readJournal();
    assert.equal(journal?.version, 3);
    assert.equal(journal?.phase, "compensating");
    await assert.rejects(recoverJournal(store, st.scope!), /不一致|modified/);
    assert.equal(await read(root, steps[0].files[0].path), "external\n");
    await assert.rejects(applySteps(steps, st.scope!, store, { compensateOnFailure: true }), /journal|恢复/);
  } finally {
    await h.fire("session_shutdown", {});
    await fs.rm(root, { recursive: true, force: true });
  }
});
