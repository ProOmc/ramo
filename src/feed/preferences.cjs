'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { writeJsonObject } = require('./store.cjs');
const { claimContainment } = require('./topics.cjs');

function topics(value) {
	return [...new Map(String(value ?? '').split(/\r?\n/).map(line=>line.trim().slice(0,100))
		.filter(Boolean).map(line=>[line.toLowerCase(),line])).values()].slice(0,12);
}

function normalize(value) {
	return { follow:topics(value?.follow).join('\n'), less:topics(value?.less).join('\n') };
}

function readPreferences(root) {
	try { return normalize(JSON.parse(fs.readFileSync(path.join(root,'preferences.json'),'utf8'))); }
	catch { return normalize(); }
}

function savePreferences(root, value) {
	const preferences = normalize(value);
	writeJsonObject(path.join(root,'preferences.json'),preferences);
	return preferences;
}

function preferenceBrief(preferences) {
	return [
		preferences.follow && 'the owner explicitly wants more of these topics:\n'+topics(preferences.follow).join(', '),
		preferences.less && 'the owner explicitly wants less of these topics:\n'+topics(preferences.less).join(', '),
	].filter(Boolean).join('\n');
}

function preferenceQueries(preferences) {
	return topics(preferences.follow).slice(0,3).map(topic=>topic+' latest updates');
}

function personalFit(preferences, reviews, now = Date.now()) {
	const filler = new Set(['a','an','the','and','on','for','to','in','of','my','that','with']);
	const words = value => (String(value ?? '').toLowerCase().match(/[\p{L}\p{N}]+/gu) || [])
		.filter(word=>!filler.has(word)).map(word=>word.length>4 ? word.replace(/s$/,'') : word);
	const follows = topics(preferences.follow).map(words);
	const less = topics(preferences.less).map(words);
	const cutoff = now - 45*86400000;
	const recent = reviews.filter(review=>review.reaction && Date.parse(review.at)>=cutoff);
	return item => {
		const terms = new Set(words([item.claim,item.topic,item.category,item.model_family].join(' ')));
		const matches = list => list.some(topic=>topic.length && topic.filter(word=>terms.has(word)).length>=Math.ceil(topic.length*0.75));
		const preference = (matches(follows)?25:0) - (matches(less)?30:0);
		const feedback = recent.reduce((total, review)=>{
			if (claimContainment(item.claim,review.claim)<0.4) return total;
			return total + (review.reaction==='up'?8:-10);
		},0);
		return preference + Math.max(-18,Math.min(16,feedback));
	};
}

module.exports = { readPreferences, savePreferences, preferenceBrief, preferenceQueries, personalFit };
