/**
 * Native spellcheck (Electron/Chromium): the context-menu template, the menu
 * attachment, session configuration and the composer/search opt-ins.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { configureSpellcheck, spellcheckMenuTemplate, attachSpellcheckContextMenu } = require('../src/native/spellcheck.cjs');

test('suggestions become replace items and a misspelled word offers Add to dictionary', () => {
	const replaced = [];
	const learned = [];
	const webContents = { replaceMisspelling: (word) => replaced.push(word) };
	const session = { addWordToSpellCheckerDictionary: (word) => { learned.push(word); return true; } };
	const template = spellcheckMenuTemplate({ misspelledWord: 'teh', dictionarySuggestions: ['the', 'ten', ''] }, webContents, session);
	assert.deepEqual(template.filter((row) => row.label).map((row) => row.label), ['the', 'ten', 'Add to dictionary']);
	assert.equal(template.some((row) => row.type === 'separator'), true);
	template.find((row) => row.label === 'the').click();
	template.find((row) => row.label === 'Add to dictionary').click();
	assert.deepEqual(replaced, ['the']);
	assert.deepEqual(learned, ['teh']);
});

test('nothing is offered when there is no misspelling', () => {
	assert.deepEqual(spellcheckMenuTemplate({ misspelledWord: '', dictionarySuggestions: [] }, {}, {}), []);
	assert.deepEqual(spellcheckMenuTemplate(undefined, {}, {}), []);
});

test('the context-menu handler builds and pops the menu only when there is something to offer', () => {
	const contents = new EventEmitter();
	contents.replaceMisspelling = () => {};
	let popups = 0;
	const Menu = { buildFromTemplate: (template) => ({ template, popup: () => { popups += 1; } }) };
	attachSpellcheckContextMenu(contents, {}, Menu);
	contents.emit('context-menu', {}, { misspelledWord: '', dictionarySuggestions: [] });
	assert.equal(popups, 0);
	contents.emit('context-menu', {}, { misspelledWord: 'recieve', dictionarySuggestions: ['receive'] });
	assert.equal(popups, 1);
});

test('configureSpellcheck enables the session, sets en-US and logs the state', () => {
	const calls = [];
	const logs = [];
	const session = {
		setSpellCheckerEnabled: (value) => calls.push(['enabled', value]),
		setSpellCheckerLanguages: (value) => calls.push(['languages', value]),
		isSpellCheckerEnabled: () => true,
		getSpellCheckerLanguages: () => ['en-US'],
		availableSpellCheckerLanguages: ['en-US'],
	};
	configureSpellcheck(session, (line) => logs.push(line));
	assert.deepEqual(calls, [['enabled', true], ['languages', ['en-US']]]);
	assert.match(logs[0], /"enabled":true/);
	assert.match(logs[0], /"languages":\["en-US"\]/);
});

test('a failing session call is logged, never thrown', () => {
	const logs = [];
	configureSpellcheck({
		setSpellCheckerEnabled: () => { throw new Error('no spellcheck'); },
		setSpellCheckerLanguages: () => {},
	}, (line) => logs.push(line));
	assert.match(logs[0], /enable failed: no spellcheck/);
});

test('the composer opts in and search/URL fields opt out', () => {
	const read = (rel) => fs.readFileSync(path.join(path.resolve('src'), rel), 'utf8');
	const composer = read('ui/conversation/Composer.tsx');
	assert.match(composer, /aria-label="Ask Ramo" spellCheck autoCorrect="on"/);
	for (const rel of ['ui/layout/Sidebar.tsx', 'ui/conversation/Home.tsx', 'ui/browser/BrowserPage.tsx', 'ui/dialogs/ApiModelDialog.tsx', 'web/ui/app.tsx']) {
		assert.match(read(rel), /spellCheck=\{false\}/, `${rel} keeps its search/URL input out of spellcheck`);
	}
});
