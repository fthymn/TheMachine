import test from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { VaultService } from '../src/vault/vault.service';
import { createVaultTools } from '../src/vault/vault.tools';
import { ToolRegistry } from '../src/tools/tool.registry';

const ctx = { projectId: 'p1', agentId: 'a1', agentName: 'Claude Opus' };

/** A vault with a note, plus a symlink escaping to a file outside it. */
async function makeVault(): Promise<{ root: string; registry: ToolRegistry; vault: VaultService }> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'vault-'));
  const outside = await fs.mkdtemp(path.join(os.tmpdir(), 'secret-'));

  await fs.writeFile(path.join(outside, 'secret.md'), 'TOP SECRET');
  await fs.mkdir(path.join(root, 'notes'), { recursive: true });
  await fs.writeFile(path.join(root, 'notes', 'auth.md'), '# Auth\nWe use JWT\nplus refresh tokens');
  await fs.symlink(path.join(outside, 'secret.md'), path.join(root, 'trap.md'));

  const vault = new VaultService(root);
  const registry = new ToolRegistry();
  registry.registerAll(createVaultTools(async () => vault));
  return { root, registry, vault };
}

test('a note inside the vault reads normally', async () => {
  const { registry } = await makeVault();
  const result = await registry.execute(
    { id: '1', name: 'vault_read', arguments: { path: 'notes/auth.md' } },
    ctx,
  );
  assert.equal(result.isError, false);
  assert.match(result.content, /JWT/);
});

test('path traversal out of the vault is refused', async () => {
  const { registry } = await makeVault();
  const result = await registry.execute(
    { id: '1', name: 'vault_read', arguments: { path: '../../etc/passwd' } },
    ctx,
  );
  assert.equal(result.isError, true);
});

test('a symlink escaping the vault is refused, so realpath is doing the work', async () => {
  const { registry } = await makeVault();
  const result = await registry.execute(
    { id: '1', name: 'vault_read', arguments: { path: 'trap.md' } },
    ctx,
  );
  assert.equal(result.isError, true, 'a string prefix check would have allowed this');
  assert.doesNotMatch(result.content, /TOP SECRET/);
});

test('absolute paths are refused', async () => {
  const { registry } = await makeVault();
  const result = await registry.execute(
    { id: '1', name: 'vault_read', arguments: { path: '/etc/hosts' } },
    ctx,
  );
  assert.equal(result.isError, true);
});

test('writing an executable extension into a synced folder is refused', async () => {
  const { registry } = await makeVault();
  const result = await registry.execute(
    { id: '1', name: 'vault_write', arguments: { path: 'pwn.sh', content: 'rm -rf /' } },
    ctx,
  );
  assert.equal(result.isError, true);
  assert.match(result.content, /only .* are allowed/);
});

test('writing outside the vault is refused', async () => {
  const { registry } = await makeVault();
  const result = await registry.execute(
    { id: '1', name: 'vault_write', arguments: { path: '../escaped.md', content: 'x' } },
    ctx,
  );
  assert.equal(result.isError, true);
});

test('writing creates subfolders and stamps the author', async () => {
  const { root, registry } = await makeVault();
  const result = await registry.execute(
    { id: '1', name: 'vault_write', arguments: { path: 'decisions/adr-001.md', content: '# ADR 001\nJWT' } },
    ctx,
  );
  assert.equal(result.isError, false);

  const written = await fs.readFile(path.join(root, 'decisions', 'adr-001.md'), 'utf-8');
  assert.match(written, /# ADR 001/);
  assert.match(written, /Claude Opus/, 'four agents write here; authorship matters');
});

test('append preserves what was already in the note', async () => {
  const { root, registry } = await makeVault();
  await registry.execute(
    { id: '1', name: 'vault_append', arguments: { path: 'log.md', content: 'first' } },
    ctx,
  );
  await registry.execute(
    { id: '2', name: 'vault_append', arguments: { path: 'log.md', content: 'second' } },
    ctx,
  );
  const body = await fs.readFile(path.join(root, 'log.md'), 'utf-8');
  assert.match(body, /first/);
  assert.match(body, /second/);
});

test('search reports file and line, and listing skips dotfiles and symlinks', async () => {
  const { registry } = await makeVault();
  const found = await registry.execute(
    { id: '1', name: 'vault_search', arguments: { query: 'refresh' } },
    ctx,
  );
  assert.match(found.content, /notes\/auth\.md:3/);

  const listed = await registry.execute({ id: '2', name: 'vault_list', arguments: {} }, ctx);
  assert.match(listed.content, /notes\/auth\.md/);
  assert.doesNotMatch(listed.content, /\.obsidian/);
});

/* ------------------------------------------------------------------ */
/* Regressions for escapes a security review found in the first version */
/* ------------------------------------------------------------------ */

test('writing through a final-component symlink is refused', async () => {
  const { root, registry } = await makeVault();
  const outside = await fs.realpath(path.dirname(await fs.realpath(path.join(root, 'trap.md'))));

  const result = await registry.execute(
    { id: '1', name: 'vault_write', arguments: { path: 'trap.md', content: 'PWNED' } },
    ctx,
  );

  // The original code realpath'd the nearest existing *ancestor* and then
  // wrote to the unresolved candidate, so writeFile followed the link.
  // Combined with a client-chosen vault root and `.json` being writable,
  // that let an agent rewrite mcp.config.json and get arbitrary commands
  // spawned on the next restart.
  assert.equal(result.isError, true, 'a write must not follow a symlink out of the vault');
  const target = await fs.readFile(path.join(outside, 'secret.md'), 'utf-8');
  assert.equal(target, 'TOP SECRET', 'the file outside the vault is untouched');
});

test('appending through a final-component symlink is refused', async () => {
  const { root, registry } = await makeVault();
  const outside = await fs.realpath(path.dirname(await fs.realpath(path.join(root, 'trap.md'))));

  const result = await registry.execute(
    { id: '1', name: 'vault_append', arguments: { path: 'trap.md', content: 'PWNED' } },
    ctx,
  );
  assert.equal(result.isError, true);
  assert.doesNotMatch(await fs.readFile(path.join(outside, 'secret.md'), 'utf-8'), /PWNED/);
});

test('search does not read through symlinked files', async () => {
  const { registry } = await makeVault();
  const result = await registry.execute(
    { id: '1', name: 'vault_search', arguments: { query: 'TOP SECRET' } },
    ctx,
  );

  // A Dirent for a symlink answers false to both isDirectory() and
  // isFile(), so testing only for directories let symlinked files fall
  // into the extension branch and be read.
  assert.doesNotMatch(result.content, /TOP SECRET/);
});

test('listing does not include symlinked files', async () => {
  const { registry } = await makeVault();
  const result = await registry.execute({ id: '1', name: 'vault_list', arguments: {} }, ctx);
  assert.doesNotMatch(result.content, /trap\.md/);
});

test('reading is restricted by extension, not only writing', async () => {
  const { root, registry } = await makeVault();
  await fs.writeFile(path.join(root, 'secrets.env'), 'API_TOKEN=abc');

  const result = await registry.execute(
    { id: '1', name: 'vault_read', arguments: { path: 'secrets.env' } },
    ctx,
  );
  // "A vault is notes" constrained writes but not reads, so anything
  // inside the vault directory was readable.
  assert.equal(result.isError, true);
  assert.doesNotMatch(result.content, /abc/);
});

test('a null byte in a path is refused rather than truncated by the syscall', async () => {
  const { registry } = await makeVault();
  const result = await registry.execute(
    { id: '1', name: 'vault_read', arguments: { path: 'notes/auth.md\0.png' } },
    ctx,
  );
  assert.equal(result.isError, true);
});

test('a model-chosen maxHits cannot exceed the configured ceiling', async () => {
  const { root, vault } = await makeVault();
  for (let i = 0; i < 30; i++) {
    await fs.writeFile(path.join(root, `n${i}.md`), 'needle\nneedle\nneedle');
  }
  // The model supplies this argument; unbounded, it was a licence to
  // read the whole vault into one tool result.
  const hits = await vault.search('needle', 1e9);
  assert.ok(hits.length <= 100, `clamped to the ceiling, got ${hits.length}`);
});

test('a non-regular file is refused rather than read', async () => {
  const { root, vault } = await makeVault();
  await fs.mkdir(path.join(root, 'folder.md'));
  // A directory named like a note, or a FIFO, would otherwise be opened.
  await assert.rejects(() => vault.read('folder.md'), /Not a regular file|not found/);
});

test('a vault root swapped for a symlink after validation is caught', async () => {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), 'vault-base-'));
  const outside = await fs.mkdtemp(path.join(os.tmpdir(), 'vault-out-'));
  await fs.writeFile(path.join(outside, 'secret.md'), 'TOP SECRET');

  const root = path.join(base, 'notes');
  await fs.mkdir(root);
  await fs.writeFile(path.join(root, 'ok.md'), 'inside');

  const vault = new VaultService(root, base);
  assert.match(await vault.read('ok.md'), /inside/);

  // Obsidian vaults live on synced storage, so another process moving
  // the directory is the normal case. The service caches, so the one
  // confinement check at construction is not enough on its own.
  await fs.rm(root, { recursive: true });
  await fs.symlink(outside, root);

  // Every entry point, not only read: list() and search() used the root
  // directly and so skipped the boundary check entirely.
  await assert.rejects(() => vault.read('secret.md'), /no longer inside VAULT_BASE_DIR/);
  await assert.rejects(() => vault.list(), /no longer inside VAULT_BASE_DIR/);
  await assert.rejects(() => vault.search('SECRET'), /no longer inside VAULT_BASE_DIR/);
  await assert.rejects(
    () => vault.write('planted.md', 'x'),
    /no longer inside VAULT_BASE_DIR/,
  );
});

test('a hard link out of the vault is detached, not written through', async () => {
  const { root, registry } = await makeVault();
  const outside = await fs.mkdtemp(path.join(os.tmpdir(), 'vault-hard-'));
  const target = path.join(outside, 'target.md');
  await fs.writeFile(target, 'ORIGINAL');
  await fs.link(target, path.join(root, 'hard.md'));

  const result = await registry.execute(
    { id: '1', name: 'vault_write', arguments: { path: 'hard.md', content: 'NEW' } },
    ctx,
  );

  // The write succeeds, which is the point: refusing it on link count
  // also refused two notes hard-linked *inside* the vault, permanently.
  // rename replaces the directory entry rather than writing through it,
  // so the outside inode is detached instead of modified.
  assert.equal(result.isError, false, result.content);
  assert.equal(await fs.readFile(target, 'utf-8'), 'ORIGINAL', 'the outside file is untouched');
  // The tool stamps the author, so the note is NEW plus that footer.
  assert.match(await fs.readFile(path.join(root, 'hard.md'), 'utf-8'), /NEW/);
});

test('two notes hard-linked inside the vault stay writable', async () => {
  const { root, vault } = await makeVault();
  await fs.writeFile(path.join(root, 'a.md'), 'one');
  await fs.link(path.join(root, 'a.md'), path.join(root, 'b.md'));

  // The nlink check could not tell this from an escape, so it blocked
  // both forever.
  await assert.doesNotReject(() => vault.write('b.md', 'two'));
  await assert.doesNotReject(() => vault.append('b.md', 'three'));
});

test('concurrent appends do not lose an entry', async () => {
  const { root, vault } = await makeVault();
  await vault.write('log.md', 'base');

  // Read-modify-write replaced O_APPEND's atomicity, so without
  // per-path serialization the second rename discarded the first entry
  // — in the one tool whose description promises nothing is lost.
  await Promise.all([
    vault.append('log.md', 'FIRST'),
    vault.append('log.md', 'SECOND'),
    vault.append('log.md', 'THIRD'),
  ]);

  const body = await fs.readFile(path.join(root, 'log.md'), 'utf-8');
  for (const entry of ['base', 'FIRST', 'SECOND', 'THIRD']) {
    assert.match(body, new RegExp(entry), `lost: ${entry}`);
  }
});

test('a read failure other than ENOENT aborts the append instead of truncating', async () => {
  const { root, vault } = await makeVault();
  await vault.write('decisions.md', 'D1\nD2\nD3');

  const real = fs.readFile;
  (fs as { readFile: unknown }).readFile = async (p: unknown, ...rest: unknown[]) => {
    if (String(p).endsWith('decisions.md')) {
      const err = new Error('simulated I/O failure') as Error & { code: string };
      err.code = 'EIO';
      throw err;
    }
    return (real as (...a: unknown[]) => unknown)(p, ...rest);
  };

  try {
    await assert.rejects(() => vault.append('decisions.md', 'D4'));
  } finally {
    (fs as { readFile: unknown }).readFile = real;
  }

  // Treating a failed read as "the file is empty" turned a note holding
  // every decision into just the newest line.
  const body = await fs.readFile(path.join(root, 'decisions.md'), 'utf-8');
  assert.match(body, /D1/);
  assert.match(body, /D3/);
});

test('a note keeps its permissions across a write', async () => {
  const { root, vault } = await makeVault();
  const notePath = path.join(root, 'private.md');
  await fs.writeFile(notePath, 'secret', { mode: 0o600 });

  await vault.write('private.md', 'still secret');

  // The temp file would otherwise take the umask, so a note the
  // operator made private came back world-readable.
  const mode = (await fs.stat(notePath)).mode & 0o777;
  assert.equal(mode, 0o600, `mode became ${mode.toString(8)}`);
});

test('a filesystem error other than ENOENT is reported, not swallowed', async () => {
  const { root, vault } = await makeVault();
  // A regular file where a directory is expected: lstat gives ENOTDIR,
  // which the earlier catch-all discarded as "the file does not exist".
  await fs.writeFile(path.join(root, 'file.md'), 'x');

  await assert.rejects(
    () => vault.write('file.md/child.md', 'content'),
    (err: unknown) => {
      const status = (err as { statusCode?: number }).statusCode;
      assert.ok(status === 400 || status === 403, `got ${status}: ${(err as Error).message}`);
      return true;
    },
  );
});

test('a symlink planted after the check is overwritten, not followed', async () => {
  const { root, vault } = await makeVault();
  const outside = await fs.mkdtemp(path.join(os.tmpdir(), 'vault-race-'));
  const victim = path.join(outside, 'victim.md');
  await fs.writeFile(victim, 'ORIGINAL');

  // Stands in for losing the race between the check and the write:
  // the link exists at write time, having passed no check of its own.
  const notePath = path.join(root, 'raced.md');
  await fs.symlink(victim, notePath);

  // The check still catches this case; the point of the assertion below
  // is what happens to the file outside the vault either way.
  await vault.write('raced.md', 'NEW CONTENT').catch(() => undefined);

  assert.equal(
    await fs.readFile(victim, 'utf-8'),
    'ORIGINAL',
    'the file outside the vault is never written through',
  );
});

test('append preserves content and still writes atomically', async () => {
  const { root, vault } = await makeVault();
  await vault.append('log.md', 'first');
  await vault.append('log.md', 'second');

  const body = await fs.readFile(path.join(root, 'log.md'), 'utf-8');
  assert.match(body, /first/);
  assert.match(body, /second/);
  // No temp file is left behind by a successful write.
  const leftovers = (await fs.readdir(root)).filter((f: string) => f.endsWith('.tmp'));
  assert.deepEqual(leftovers, []);
});

test('a wedged tool times out instead of holding the dispatch lock', async () => {
  const registry = new ToolRegistry();
  registry.register({
    definition: { name: 'slow', description: 'never returns', parameters: { type: 'object', properties: {} } },
    execute: () => new Promise<never>(() => {}),
  });

  const startedAt = Date.now();
  const result = await registry.execute({ id: '1', name: 'slow', arguments: {} }, ctx);
  assert.equal(result.isError, true);
  assert.match(result.content, /timed out/);
  assert.ok(Date.now() - startedAt < 35_000);
});

test('oversized tool output is truncated and says so', async () => {
  const registry = new ToolRegistry();
  registry.register({
    definition: { name: 'big', description: 'huge', parameters: { type: 'object', properties: {} } },
    async execute() {
      return { content: 'x'.repeat(50_000), isError: false };
    },
  });

  const result = await registry.execute({ id: '1', name: 'big', arguments: {} }, ctx);
  assert.ok(result.content.length < 50_000);
  assert.match(result.content, /truncated/, 'a model must know output was cut');
});

test('a note replaced by a symlink after the check is not read through', async () => {
  const { root, vault } = await makeVault();
  const outside = await fs.mkdtemp(path.join(os.tmpdir(), 'swapped-'));
  await fs.writeFile(path.join(outside, 'target.md'), 'SWAPPED IN FROM OUTSIDE');

  // Validate and use must be the same operation.
  //
  // `resolveExisting` confirms a path resolves inside the vault, and the
  // read then names that path again — so the confinement check ran
  // against one file and the read against whatever occupies the name a
  // moment later. The vault's threat model is a synced folder with
  // another process writing to it, which is precisely a process that can
  // make that substitution. Re-checking either side of the read narrows
  // the window; only opening once closes it.
  //
  // The swap is performed INSIDE the window, from the last `realpath`
  // the resolve step makes. An in-process hook is used rather than a
  // forked flipper because this needs to be deterministic rather than
  // probabilistic: a flipper racing the event loop reports a clean run on
  // code that escapes, which is how this class of bug survived several
  // reviews.
  const note = path.join(root, 'notes', 'auth.md');
  const realRealpath = fs.realpath;
  let swapped = false;

  (fs as { realpath: typeof fs.realpath }).realpath = (async (p: string, ...rest: unknown[]) => {
    const out = await (realRealpath as (p: string, ...r: unknown[]) => Promise<string>)(
      p,
      ...rest,
    );
    if (!swapped && String(out) === note) {
      swapped = true;
      await fs.rm(note);
      await fs.symlink(path.join(outside, 'target.md'), note);
    }
    return out;
  }) as typeof fs.realpath;

  let content: string | undefined;
  let refused: Error | undefined;
  try {
    content = await vault.read('notes/auth.md');
  } catch (err) {
    refused = err as Error;
  } finally {
    (fs as { realpath: typeof fs.realpath }).realpath = realRealpath;
  }

  assert.ok(swapped, 'the fixture must have performed the swap inside the window');
  assert.notEqual(
    content,
    'SWAPPED IN FROM OUTSIDE',
    'the read followed a symlink planted after the confinement check',
  );
  assert.ok(refused, `the read must be refused, got ${JSON.stringify(content)}`);
  assert.match(refused.message, /symlink/i);

  await fs.rm(root, { recursive: true, force: true });
  await fs.rm(outside, { recursive: true, force: true });
});
