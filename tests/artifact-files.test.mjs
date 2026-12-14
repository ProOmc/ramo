// Artifact cards from write/edit tool calls: absolute paths pass through and
// relative paths resolve against the session's working directory.
import test from 'node:test';
import assert from 'node:assert/strict';
import { artifactFiles, resolveArtifactPath } from '../build/application.js';

const call = (name, args) => ({ content: [{ type: 'toolCall', name, arguments: args }] });

test('relative artifact paths resolve against the session cwd', () => {
  assert.equal(
    resolveArtifactPath('knowledge-params/index.html', 'C:\\Users\\owner\\AppData\\Roaming\\Ramo\\work\\assistant'),
    'C:\\Users\\owner\\AppData\\Roaming\\Ramo\\work\\assistant\\knowledge-params\\index.html',
  );
  assert.equal(resolveArtifactPath('C:\\work\\a.html', 'C:\\other'), 'C:\\work\\a.html', 'absolute paths are untouched');
  assert.equal(resolveArtifactPath('src/a.ts', '/home/owner/project'), '/home/owner/project/src/a.ts', 'posix roots stay rooted');
  assert.equal(resolveArtifactPath('.\\a.html', 'C:\\work'), 'C:\\work\\a.html', 'a leading dot is dropped');
  assert.equal(resolveArtifactPath('rel.html', ''), '', 'no cwd means no unreliable guess');
});

test('write and edit tool calls become file cards, relative or absolute', () => {
  assert.deepEqual(
    artifactFiles(call('write', { path: 'knowledge-params/index.html' }), 5, 'C:\\work\\assistant'),
    [{ path: 'C:\\work\\assistant\\knowledge-params\\index.html', at: 5 }],
  );
  assert.deepEqual(
    artifactFiles(call('edit', { path: 'C:/work/assistant/knowledge-params/index.html', edits: [] }), 7, ''),
    [{ path: 'C:/work/assistant/knowledge-params/index.html', at: 7 }],
  );
  assert.deepEqual(artifactFiles(call('read', { path: 'x.html' }), 1, 'C:\\work'), [], 'read is not an artifact');
  assert.deepEqual(artifactFiles(call('write', {}), 1, 'C:\\work'), [], 'a call without a path adds nothing');
  const twice = { content: [
    { type: 'toolCall', name: 'write', arguments: { path: 'a.html' } },
    { type: 'toolCall', name: 'edit', arguments: { path: 'a.html' } },
  ] };
  assert.deepEqual(artifactFiles(twice, 1, 'C:\\work'), [{ path: 'C:\\work\\a.html', at: 1 }], 'the same file is one card');
});

test('the shared chat registry shape (toolCalls and parts) yields cards too', () => {
  // Rows rebuilt from the shared registry have no content blocks: the calls
  // live in toolCalls (and parts), which is the shape that lost the card.
  const shared = {
    role: 'assistant', text: 'edited the file',
    toolCalls: [{ id: 'c1', name: 'edit', arguments: { path: 'knowledge-params/index.html' } }],
    parts: [{ type: 'toolCall', call: { id: 'c1', name: 'edit', arguments: { path: 'knowledge-params/index.html' } } }],
  };
  assert.deepEqual(artifactFiles(shared, 9, 'C:\\work\\assistant'), [{ path: 'C:\\work\\assistant\\knowledge-params\\index.html', at: 9 }]);
  // A JSON-string arguments payload parses the same way.
  const stringArgs = { toolCalls: [{ name: 'write', arguments: '{"path":"notes.md"}' }] };
  assert.deepEqual(artifactFiles(stringArgs, 2, 'C:\\work'), [{ path: 'C:\\work\\notes.md', at: 2 }]);
});
