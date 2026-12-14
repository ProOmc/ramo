/**
 * Collapsed-by-default detail blocks (web + desktop): reasoning and
 * tool-use indicators fold to one slim line, expand on tap, and the
 * remembered preference defaults to collapsed. Reply text stays visible.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const read = (rel) => fs.readFileSync(path.join(path.resolve('src'), rel), 'utf8');

test('web: activity and individual reply details all start closed', () => {
  const source=read('web/ui/app.tsx');
  assert.ok(!source.includes('rememberDetailDefault'));
  assert.ok(source.includes('<details className={\'web-process \'+className}>'));
  assert.ok(source.includes('<details className="web-reply-stats">'));
  assert.ok(!source.includes('open={live}'));
});

test('web: activity groups keep tool arguments out of the default view', () => {
  const source=read('web/ui/app.tsx');
  assert.ok(source.includes('function chatTurns'));
  assert.ok(source.includes('className="web-saved-activity"'));
  assert.ok(source.includes('<SavedActivity steps={turn.activity} />'));
  assert.ok(source.includes('argumentText(step.call.arguments)'));
  assert.ok(source.includes('web-message-body'));
});

test('desktop: activity and thinking start closed for each reply', () => {
  const source=read('ui/conversation/ActivityTimeline.tsx');
  assert.ok(source.includes('const [expanded, setExpanded] = useState(false)'));
  assert.ok(source.includes('open={openReasoning[group.call.id] ?? false}'));
  assert.ok(!source.includes('rememberDetailDefault'));
});
