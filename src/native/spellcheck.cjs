'use strict';

/**
 * Electron/Chromium native spellchecking; no custom dictionary or spelling
 * model. On Windows en-US is served by the OS spellchecker (no Hunspell
 * download), which is why other Electron apps have no en-US .bdic either.
 */

/**
 * Turn spellchecking on for one session and select en-US.
 * `log` receives one diagnostic line (the resulting session state) so a
 * missing underline can be traced after a restart instead of guessed at.
 */
function configureSpellcheck(session, log = () => {}) {
	if (!session) return;
	try { if (typeof session.setSpellCheckerEnabled === 'function') session.setSpellCheckerEnabled(true); }
	catch (error) { log(`enable failed: ${error?.message || error}`); }
	try { if (typeof session.setSpellCheckerLanguages === 'function') session.setSpellCheckerLanguages(['en-US']); }
	catch (error) { log(`language failed: ${error?.message || error}`); }
	const state = {};
	try { state.enabled = typeof session.isSpellCheckerEnabled === 'function' ? session.isSpellCheckerEnabled() : null; } catch { /* older Electron */ }
	try { state.languages = typeof session.getSpellCheckerLanguages === 'function' ? session.getSpellCheckerLanguages() : null; } catch { /* older Electron */ }
	try { state.available = Array.isArray(session.availableSpellCheckerLanguages) ? session.availableSpellCheckerLanguages.length : null; } catch { /* older Electron */ }
	log(JSON.stringify(state));
}

function spellcheckMenuTemplate(params, webContents, session) {
	const misspelledWord = typeof params?.misspelledWord === 'string' ? params.misspelledWord.trim() : '';
	const suggestions = Array.isArray(params?.dictionarySuggestions)
		? params.dictionarySuggestions.filter((value) => typeof value === 'string' && value.trim()).map((value) => value.trim())
		: [];
	if (!misspelledWord && suggestions.length === 0) return [];

	const template = suggestions.map((suggestion) => ({
		label: suggestion,
		click: () => { if (typeof webContents?.replaceMisspelling === 'function') webContents.replaceMisspelling(suggestion); },
	}));

	if (misspelledWord) {
		if (template.length) template.push({ type: 'separator' });
		template.push({
			label: 'Add to dictionary',
			click: () => {
				if (typeof session?.addWordToSpellCheckerDictionary !== 'function') return;
				void Promise.resolve(session.addWordToSpellCheckerDictionary(misspelledWord)).catch(() => {});
			},
		});
	}
	return template;
}

function attachSpellcheckContextMenu(webContents, session, Menu) {
	if (!webContents || typeof webContents.on !== 'function' || !Menu || typeof Menu.buildFromTemplate !== 'function') return;
	webContents.on('context-menu', (_event, params) => {
		const template = spellcheckMenuTemplate(params, webContents, session);
		if (template.length === 0) return;
		const menu = Menu.buildFromTemplate(template);
		menu.popup();
	});
}

module.exports = { configureSpellcheck, spellcheckMenuTemplate, attachSpellcheckContextMenu };
